import crypto from "crypto";
import { randomUUID } from "crypto";
import { eq } from "@ticketing/db";
import { connectDB, db } from "@/db";
import { holds } from "@/payment/hold.table";
import { payments } from "@/payment/payment.table";
import { outboxEvents } from "@/outbox/outbox.table";
import { processedEvents } from "@/outbox/processed-events.table";
import { holdRepository } from "@/payment/hold.repository";
import { paymentRepository } from "@/payment/payment.repository";
import { paymentService } from "@/payment/payment.service";
import { runExpiryCheck } from "@/payment/expiry.job";
import { TOPICS, type BookingSeatHeld } from "@ticketing/kafka-client";

const WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET!;
const KEY_SECRET = process.env.RAZORPAY_KEY_SECRET!;

beforeAll(() => connectDB());
afterEach(async () => {
  await db.delete(payments);
  await db.delete(holds);
  await db.delete(outboxEvents);
  await db.delete(processedEvents);
});

const seedHoldAndPayment = async (
  opts: {
    holdStatus?: "pending" | "completed" | "failed";
    paymentStatus?: "created" | "captured" | "failed";
    expiresAt?: Date;
  } = {},
) => {
  const bookingId = randomUUID();
  const userId = randomUUID();
  const razorpayOrderId = `order_${randomUUID()}`;

  await db.transaction((tx) =>
    holdRepository.createIfAbsentWithTx(tx, {
      bookingId,
      userId,
      eventId: randomUUID(),
      seatIds: ["seat-1"],
      seatNumbers: ["Seat 1"],
      amount: 5000,
      razorpayOrderId,
      expiresAt: opts.expiresAt ?? new Date(Date.now() + 60_000),
      status: opts.holdStatus ?? "pending",
    }),
  );
  await db.transaction((tx) =>
    paymentRepository.createWithTx(tx, {
      bookingId,
      razorpayOrderId,
      amount: 5000,
      status: opts.paymentStatus ?? "created",
    }),
  );

  return { bookingId, userId, razorpayOrderId };
};

const webhookPayload = (event: string, orderId: string, paymentId: string) =>
  JSON.stringify({
    event,
    payload: { payment: { entity: { id: paymentId, order_id: orderId } } },
  });

const sign = (body: string, secret: string) =>
  crypto.createHmac("sha256", secret).update(body).digest("hex");

const holdStatus = async (bookingId: string) => {
  const [hold] = await db
    .select()
    .from(holds)
    .where(eq(holds.bookingId, bookingId));
  return hold.status;
};

const queuedTopics = async () =>
  (await db.select().from(outboxEvents)).map((row) => row.topic);

describe("onSeatHeld — repeated messages", () => {
  const seatHeldMessage = (
    overrides: Partial<BookingSeatHeld> = {},
  ): BookingSeatHeld => ({
    messageId: randomUUID(),
    bookingId: randomUUID(),
    userId: randomUUID(),
    eventId: randomUUID(),
    seatIds: ["seat-1"],
    seatNumbers: ["Seat 1"],
    amount: 5000,
    expiresAt: new Date(Date.now() - 1000).toISOString(),
    ...overrides,
  });

  const settleHold = (bookingId: string, status: "completed" | "failed") =>
    db.update(holds).set({ status }).where(eq(holds.bookingId, bookingId));

  it("records a pending hold and marks the message processed", async () => {
    const msg = seatHeldMessage();

    await paymentService.onSeatHeld(msg);

    expect(await holdRepository.findByBookingId(msg.bookingId)).toMatchObject({
      bookingId: msg.bookingId,
      userId: msg.userId,
      eventId: msg.eventId,
      seatIds: msg.seatIds,
      seatNumbers: msg.seatNumbers,
      amount: msg.amount,
      expiresAt: new Date(msg.expiresAt),
      status: "pending",
    });
    expect(await holdRepository.isProcessed(msg.messageId)).toBe(true);
  });

  it.each(["completed", "failed"] as const)(
    "keeps a %s hold settled when the same message is redelivered",
    async (status) => {
      const msg = seatHeldMessage();
      await paymentService.onSeatHeld(msg);
      await settleHold(msg.bookingId, status);

      await paymentService.onSeatHeld(msg);
      expect(await holdStatus(msg.bookingId)).toBe(status);

      await runExpiryCheck();
      expect(await holdStatus(msg.bookingId)).toBe(status);
      expect(await queuedTopics()).toEqual([]);
    },
  );

  it("keeps a completed hold settled when its processed_events row is gone", async () => {
    const msg = seatHeldMessage();
    await paymentService.onSeatHeld(msg);
    await settleHold(msg.bookingId, "completed");
    await db.delete(processedEvents);
    const before = await holdRepository.findByBookingId(msg.bookingId);

    await paymentService.onSeatHeld({
      ...msg,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });

    expect(await holdRepository.findByBookingId(msg.bookingId)).toEqual(before);
    expect(await holdRepository.isProcessed(msg.messageId)).toBe(true);
  });
});

describe("handleWebhook — signature correctness against real HMAC", () => {
  it("rejects a tampered payload without mutating any state", async () => {
    const { razorpayOrderId } = await seedHoldAndPayment();
    const rawBody = webhookPayload(
      "payment.captured",
      razorpayOrderId,
      "pay_1",
    );
    const signature = sign(rawBody, WEBHOOK_SECRET);
    const tampered = rawBody.replace("payment.captured", "payment.failed");

    await expect(
      paymentService.handleWebhook(tampered, signature),
    ).rejects.toMatchObject({ statusCode: 400 });

    const [payment] = await db
      .select()
      .from(payments)
      .where(eq(payments.razorpayOrderId, razorpayOrderId));
    expect(payment.status).toBe("created"); // untouched
  });

  it("a valid captured webhook completes the hold and queues PAYMENT_COMPLETED exactly once", async () => {
    const { bookingId, razorpayOrderId } = await seedHoldAndPayment();
    const rawBody = webhookPayload(
      "payment.captured",
      razorpayOrderId,
      "pay_1",
    );

    await paymentService.handleWebhook(rawBody, sign(rawBody, WEBHOOK_SECRET));

    const [hold] = await db
      .select()
      .from(holds)
      .where(eq(holds.bookingId, bookingId));
    expect(hold.status).toBe("completed");

    const completedRows = await db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.topic, TOPICS.PAYMENT_COMPLETED));
    expect(completedRows).toHaveLength(1);
  });

  it("concurrent duplicate webhook deliveries complete the hold only once (compare-and-swap)", async () => {
    const { bookingId, razorpayOrderId } = await seedHoldAndPayment();
    const rawBody = webhookPayload(
      "payment.captured",
      razorpayOrderId,
      "pay_1",
    );
    const signature = sign(rawBody, WEBHOOK_SECRET);

    // Simulates Razorpay's documented at-least-once webhook redelivery.
    await Promise.all([
      paymentService.handleWebhook(rawBody, signature),
      paymentService.handleWebhook(rawBody, signature),
    ]);

    const completedRows = await db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.topic, TOPICS.PAYMENT_COMPLETED));
    expect(completedRows).toHaveLength(1); // the WHERE status='pending' guard wins the race exactly once

    const [hold] = await db
      .select()
      .from(holds)
      .where(eq(holds.bookingId, bookingId));
    expect(hold.status).toBe("completed");
  });

  it("defense in depth: a late 'payment.failed' webhook cannot revert an already-captured payment", async () => {
    const { bookingId, razorpayOrderId } = await seedHoldAndPayment();
    const capturedBody = webhookPayload(
      "payment.captured",
      razorpayOrderId,
      "pay_1",
    );
    await paymentService.handleWebhook(
      capturedBody,
      sign(capturedBody, WEBHOOK_SECRET),
    );

    // A stale/out-of-order "failed" webhook for the same order arrives after capture.
    const failedBody = webhookPayload(
      "payment.failed",
      razorpayOrderId,
      "pay_1",
    );
    await paymentService.handleWebhook(
      failedBody,
      sign(failedBody, WEBHOOK_SECRET),
    );

    const [hold] = await db
      .select()
      .from(holds)
      .where(eq(holds.bookingId, bookingId));
    expect(hold.status).toBe("completed"); // not reverted

    const failedRows = await db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.topic, TOPICS.PAYMENT_FAILED));
    expect(failedRows).toHaveLength(0); // no compensation for an already-settled payment
  });
});

describe("handleWebhook — declined attempts", () => {
  const sendWebhook = (event: string, orderId: string, paymentId: string) => {
    const body = webhookPayload(event, orderId, paymentId);
    return paymentService.handleWebhook(body, sign(body, WEBHOOK_SECRET));
  };

  it("completes the hold when a retry succeeds after a declined attempt", async () => {
    const { bookingId, razorpayOrderId } = await seedHoldAndPayment();

    await sendWebhook("payment.failed", razorpayOrderId, "pay_declined");
    expect(await holdStatus(bookingId)).toBe("pending");
    expect(await queuedTopics()).toEqual([]);

    await sendWebhook("payment.captured", razorpayOrderId, "pay_retry");
    expect(await holdStatus(bookingId)).toBe("completed");

    const outbox = await db.select().from(outboxEvents);
    expect(outbox).toHaveLength(1);
    expect(outbox[0].topic).toBe(TOPICS.PAYMENT_COMPLETED);
    expect(outbox[0].payload).toMatchObject({
      bookingId,
      razorpayOrderId,
      razorpayPaymentId: "pay_retry",
      amount: 5000,
    });

    const payment = await paymentRepository.findByOrderId(razorpayOrderId);
    expect(payment).toMatchObject({
      status: "captured",
      razorpayPaymentId: "pay_retry",
    });
  });

  it("fails the hold as hold_expired when the customer never retries", async () => {
    const { bookingId, razorpayOrderId } = await seedHoldAndPayment({
      expiresAt: new Date(Date.now() - 1000),
    });

    await sendWebhook("payment.failed", razorpayOrderId, "pay_declined");
    expect(await holdStatus(bookingId)).toBe("pending");

    await runExpiryCheck();
    expect(await holdStatus(bookingId)).toBe("failed");

    const outbox = await db.select().from(outboxEvents);
    expect(outbox).toHaveLength(1);
    expect(outbox[0].topic).toBe(TOPICS.PAYMENT_FAILED);
    expect(outbox[0].payload).toMatchObject({
      bookingId,
      reason: "hold_expired",
    });
  });
});

describe("verifyPayment — signature validity is necessary but not sufficient", () => {
  it("accepts a correctly signed payment and completes the hold", async () => {
    const { bookingId, userId, razorpayOrderId } = await seedHoldAndPayment();
    const paymentId = "pay_test_1";
    const signature = sign(`${razorpayOrderId}|${paymentId}`, KEY_SECRET);

    const result = await paymentService.verifyPayment(
      bookingId,
      userId,
      razorpayOrderId,
      paymentId,
      signature,
    );
    expect(result.status).toBe("captured");

    const [hold] = await db
      .select()
      .from(holds)
      .where(eq(holds.bookingId, bookingId));
    expect(hold.status).toBe("completed");
  });

  it("rejects a forged signature without settling the hold, so the genuine webhook still completes it", async () => {
    const { bookingId, userId, razorpayOrderId } = await seedHoldAndPayment();
    const paymentId = "pay_test_1";

    await expect(
      paymentService.verifyPayment(
        bookingId,
        userId,
        razorpayOrderId,
        paymentId,
        "forged-signature",
      ),
    ).rejects.toMatchObject({ statusCode: 400 });

    expect(await holdStatus(bookingId)).toBe("pending");
    expect(await queuedTopics()).toEqual([]);
    expect(
      await paymentRepository.findByOrderId(razorpayOrderId),
    ).toMatchObject({ status: "created", razorpayPaymentId: null });

    const body = webhookPayload("payment.captured", razorpayOrderId, paymentId);
    await paymentService.handleWebhook(body, sign(body, WEBHOOK_SECRET));

    expect(await holdStatus(bookingId)).toBe("completed");
    expect(await queuedTopics()).toEqual([TOPICS.PAYMENT_COMPLETED]);
  });

  it("completes a genuine payment that arrives after expiresAt while the hold is still pending", async () => {
    const { bookingId, userId, razorpayOrderId } = await seedHoldAndPayment({
      expiresAt: new Date(Date.now() - 1000),
    });
    const paymentId = "pay_late";

    await expect(
      paymentService.verifyPayment(
        bookingId,
        userId,
        razorpayOrderId,
        paymentId,
        sign(`${razorpayOrderId}|${paymentId}`, KEY_SECRET),
      ),
    ).resolves.toEqual({ status: "captured", bookingId });

    expect(await holdStatus(bookingId)).toBe("completed");
    expect(await queuedTopics()).toEqual([TOPICS.PAYMENT_COMPLETED]);

    await runExpiryCheck();
    expect(await holdStatus(bookingId)).toBe("completed");
    expect(await queuedTopics()).toEqual([TOPICS.PAYMENT_COMPLETED]);
  });

  it("rejects a genuine payment with 409 once the expiry job has failed the hold", async () => {
    const { bookingId, userId, razorpayOrderId } = await seedHoldAndPayment({
      expiresAt: new Date(Date.now() - 1000),
    });
    await runExpiryCheck();
    const paymentId = "pay_too_late";

    await expect(
      paymentService.verifyPayment(
        bookingId,
        userId,
        razorpayOrderId,
        paymentId,
        sign(`${razorpayOrderId}|${paymentId}`, KEY_SECRET),
      ),
    ).rejects.toMatchObject({ statusCode: 409 });

    expect(await holdStatus(bookingId)).toBe("failed");
    expect(await queuedTopics()).toEqual([TOPICS.PAYMENT_FAILED]);
  });

  it("settles the hold exactly once when verify races the expiry job", async () => {
    const { bookingId, userId, razorpayOrderId } = await seedHoldAndPayment({
      expiresAt: new Date(Date.now() - 1000),
    });
    const paymentId = "pay_race";

    const [verify] = await Promise.allSettled([
      paymentService.verifyPayment(
        bookingId,
        userId,
        razorpayOrderId,
        paymentId,
        sign(`${razorpayOrderId}|${paymentId}`, KEY_SECRET),
      ),
      runExpiryCheck(),
    ]);

    const paid = verify.status === "fulfilled";
    expect(await holdStatus(bookingId)).toBe(paid ? "completed" : "failed");
    expect(await queuedTopics()).toEqual([
      paid ? TOPICS.PAYMENT_COMPLETED : TOPICS.PAYMENT_FAILED,
    ]);
  });

  it("rejects a valid payment that belongs to a different booking", async () => {
    const cheap = await seedHoldAndPayment();
    const expensive = await seedHoldAndPayment();
    const paymentId = "pay_for_cheap";

    await expect(
      paymentService.verifyPayment(
        expensive.bookingId,
        expensive.userId,
        cheap.razorpayOrderId,
        paymentId,
        sign(`${cheap.razorpayOrderId}|${paymentId}`, KEY_SECRET),
      ),
    ).rejects.toMatchObject({ statusCode: 404 });

    expect(await holdStatus(expensive.bookingId)).toBe("pending");
    expect(await queuedTopics()).toEqual([]);
  });
});

describe("handleWebhook — payments captured around hold expiry", () => {
  it("completes a hold that is past expiresAt but still pending", async () => {
    const { bookingId, razorpayOrderId } = await seedHoldAndPayment({
      expiresAt: new Date(Date.now() - 1000),
    });
    const body = webhookPayload(
      "payment.captured",
      razorpayOrderId,
      "pay_late",
    );

    await paymentService.handleWebhook(body, sign(body, WEBHOOK_SECRET));

    expect(await holdStatus(bookingId)).toBe("completed");
    expect(await queuedTopics()).toEqual([TOPICS.PAYMENT_COMPLETED]);
  });

  it("never confirms a booking whose hold has already failed", async () => {
    const { bookingId, razorpayOrderId } = await seedHoldAndPayment({
      holdStatus: "failed",
    });
    const body = webhookPayload(
      "payment.captured",
      razorpayOrderId,
      "pay_late",
    );

    await paymentService.handleWebhook(body, sign(body, WEBHOOK_SECRET));

    expect(await holdStatus(bookingId)).toBe("failed");
    expect(await queuedTopics()).toEqual([]);
  });
});
