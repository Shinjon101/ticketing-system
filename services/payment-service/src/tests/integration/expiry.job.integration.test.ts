import { randomUUID } from "crypto";
import { eq } from "@ticketing/db";
import { connectDB, db } from "@/db";
import { holds } from "@/payment/hold.table";
import { outboxEvents } from "@/outbox/outbox.table";
import { holdRepository } from "@/payment/hold.repository";
import { runExpiryCheck } from "@/payment/expiry.job";
import { publishPaymentFailed } from "@/payment/payment.service";
import { TOPICS } from "@ticketing/kafka-client";

beforeAll(() => connectDB());
afterEach(async () => {
  await db.delete(holds);
  await db.delete(outboxEvents);
});

const seedHold = async (
  status: "pending" | "completed",
  expiresAt: Date,
): Promise<string> => {
  const bookingId = randomUUID();
  await db.transaction((tx) =>
    holdRepository.createIfAbsentWithTx(tx, {
      bookingId,
      userId: randomUUID(),
      eventId: randomUUID(),
      seatIds: ["seat-1"],
      seatNumbers: ["Seat 1"],
      amount: 5000,
      expiresAt,
      status,
    }),
  );
  return bookingId;
};

describe("runExpiryCheck", () => {
  it("fails expired pending holds and queues PAYMENT_FAILED", async () => {
    await seedHold("pending", new Date(Date.now() - 1000));
    await runExpiryCheck();

    const rows = await db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.topic, TOPICS.PAYMENT_FAILED));
    expect(rows).toHaveLength(1);
    expect(rows[0].payload.reason).toBe("hold_expired");
  });

  it("leaves not-yet-expired holds untouched", async () => {
    await seedHold("pending", new Date(Date.now() + 60_000));
    await runExpiryCheck();

    const rows = await db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.topic, TOPICS.PAYMENT_FAILED));
    expect(rows).toHaveLength(0);
  });

  it("never touches an already-completed hold, even if its expiresAt has passed", async () => {
    // Proves the query's own status filter is the safety net — not incidental timing.
    await seedHold("completed", new Date(Date.now() - 1000));
    await runExpiryCheck();

    const rows = await db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.topic, TOPICS.PAYMENT_FAILED));
    expect(rows).toHaveLength(0);
  });
});

describe("publishPaymentFailed: guard against the expiry-vs-payment race", () => {
  it("refuses to fail a hold that completed after the expiry job selected it", async () => {
    const bookingId = await seedHold("completed", new Date(Date.now() - 1000));

    const published = await publishPaymentFailed(bookingId, "hold_expired");

    expect(published).toBe(false);
    const outbox = await db.select().from(outboxEvents);
    expect(outbox).toHaveLength(0);
    const [hold] = await db
      .select()
      .from(holds)
      .where(eq(holds.bookingId, bookingId));
    expect(hold.status).toBe("completed");
  });

  it("fails a hold that is still pending and queues exactly one PAYMENT_FAILED", async () => {
    const bookingId = await seedHold("pending", new Date(Date.now() - 1000));

    const published = await publishPaymentFailed(bookingId, "hold_expired");

    expect(published).toBe(true);
    const outbox = await db.select().from(outboxEvents);
    expect(outbox).toHaveLength(1);
    expect(outbox[0].topic).toBe(TOPICS.PAYMENT_FAILED);
    expect(outbox[0].payload.bookingId).toBe(bookingId);
  });
});
