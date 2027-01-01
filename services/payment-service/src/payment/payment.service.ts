import { env } from "@/config/env";
import { verifyPaymentSignature, verifyWebhookSignature } from "./signature";
import crypto from "crypto";
import { db } from "@/db";
import { BookingSeatHeld, TOPICS } from "@ticketing/kafka-client";
import Razorpay from "razorpay";
import { holdRepository } from "./hold.repository";
import { logger } from "@/config/logger";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  GoneError,
  NotFoundError,
} from "@ticketing/common";
import { paymentRepository } from "./payment.repository";
import { holds } from "./hold.table";
import { and, eq } from "@ticketing/db";
import { outboxRepository } from "@/outbox/outbox.repository";

const razorpay = new Razorpay({
  key_id: env.RAZORPAY_KEY_ID,
  key_secret: env.RAZORPAY_KEY_SECRET,
});

const RAZORPAY_PAYMENT_TIMEOUT_MS = 15 * 60 * 1000;
const PAYMENT_EXPIRY_HEADROOM_MS = 5 * 60 * 1000;

export const paymentService = {
  onSeatHeld: async (msg: BookingSeatHeld): Promise<void> => {
    const {
      messageId,
      bookingId,
      userId,
      eventId,
      seatIds,
      seatNumbers,
      amount,
      expiresAt,
    } = msg;

    if (await holdRepository.isProcessed(messageId)) {
      logger.debug(
        { messageId, bookingId },
        "booking.seat_held already processed",
      );
      return;
    }

    let created = false;

    await db.transaction(async (tx) => {
      created = await holdRepository.createIfAbsentWithTx(tx, {
        bookingId,
        userId,
        eventId,
        seatIds,
        seatNumbers,
        amount,
        expiresAt: new Date(expiresAt),
        status: "pending",
      });

      await holdRepository.markProcessedWithTx(
        tx,
        messageId,
        TOPICS.BOOKING_SEAT_HELD,
      );
    });

    if (!created) {
      logger.warn(
        { messageId, bookingId },
        "Hold already exists: leaving it unchanged",
      );
      return;
    }

    logger.info({ bookingId, expiresAt }, "Hold recorded");
  },

  createOrder: async (bookingId: string, userId: string) => {
    const hold = await holdRepository.findByBookingId(bookingId);

    if (!hold) throw new NotFoundError("No active hold found for this booking");
    if (hold.userId !== userId) throw new ForbiddenError("Forbidden");
    if (hold.status !== "pending") {
      throw new ConflictError(`Hold is already ${hold.status}`);
    }
    if (new Date() > hold.expiresAt) {
      throw new GoneError("Seat hold has expired");
    }

    if (hold.razorpayOrderId) {
      const existing = await paymentRepository.findByOrderId(
        hold.razorpayOrderId,
      );
      if (existing) {
        return {
          orderId: hold.razorpayOrderId,
          amount: hold.amount,
          currency: "INR",
          keyId: env.RAZORPAY_KEY_ID,
        };
      }
    }

    const order = await razorpay.orders.create({
      amount: hold.amount,
      currency: "INR",
      receipt: bookingId,
      notes: { bookingId, userId, eventId: hold.eventId },
    });

    await db.transaction(async (tx) => {
      await paymentRepository.createWithTx(tx, {
        bookingId,
        razorpayOrderId: order.id,
        amount: hold.amount,
        status: "created",
      });

      await tx
        .update(holds)
        .set({
          razorpayOrderId: order.id,
          updatedAt: new Date(),
          expiresAt: new Date(
            hold.expiresAt.getTime() +
              RAZORPAY_PAYMENT_TIMEOUT_MS +
              PAYMENT_EXPIRY_HEADROOM_MS,
          ),
        })
        .where(eq(holds.bookingId, bookingId));
    });

    logger.info(
      { bookingId, orderId: order.id, amount: hold.amount },
      "Razorpay order created",
    );

    return {
      orderId: order.id,
      amount: hold.amount,
      currency: "INR",
      keyId: env.RAZORPAY_KEY_ID,
    };
  },

  verifyPayment: async (
    bookingId: string,
    userId: string,
    razorpayOrderId: string,
    razorpayPaymentId: string,
    razorpaySignature: string,
  ) => {
    const hold = await holdRepository.findByBookingId(bookingId);
    if (!hold) throw new NotFoundError("No hold found for this booking");
    if (hold.userId !== userId) throw new ForbiddenError("Forbidden");
    if (hold.status !== "pending")
      throw new ConflictError(`Hold is already ${hold.status}`);
    if (hold.razorpayOrderId !== razorpayOrderId) {
      throw new NotFoundError("Order does not belong to this booking");
    }

    if (
      !verifyPaymentSignature(
        razorpayOrderId,
        razorpayPaymentId,
        env.RAZORPAY_KEY_SECRET,
        razorpaySignature,
      )
    ) {
      logger.warn(
        { bookingId, razorpayOrderId },
        "Signature verification failed",
      );
      throw new BadRequestError("Payment signature verification failed");
    }

    const completed = await completeCapturedPayment({
      bookingId,
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
    });
    if (!completed)
      throw new ConflictError("Payment could not be completed for this hold");

    return { status: "captured", bookingId };
  },

  handleWebhook: async (
    rawBody: string,
    razorpaySignatureHeader: string,
  ): Promise<void> => {
    if (
      !verifyWebhookSignature(
        rawBody,
        env.RAZORPAY_WEBHOOK_SECRET,
        razorpaySignatureHeader,
      )
    ) {
      throw new BadRequestError("Webhook signature verification failed");
    }

    const event = JSON.parse(rawBody) as {
      event: string;
      payload: Record<string, unknown>;
    };
    const paymentEntity = (
      event.payload as { payment: { entity: { order_id: string; id: string } } }
    ).payment?.entity;

    if (!paymentEntity) return;

    const payment = await paymentRepository.findByOrderId(
      paymentEntity.order_id,
    );
    if (!payment) return;

    if (event.event === "payment.captured" && payment.status !== "captured") {
      await completeCapturedPayment({
        bookingId: payment.bookingId,
        razorpayOrderId: paymentEntity.order_id,
        razorpayPaymentId: paymentEntity.id,
        razorpaySignature: razorpaySignatureHeader,
      });
    }

    if (event.event === "payment.failed" && payment.status === "created") {
      // One declined attempt, not a failed booking: the customer can retry on the
      // same order until the hold expires.
      logger.info(
        {
          bookingId: payment.bookingId,
          razorpayOrderId: paymentEntity.order_id,
          razorpayPaymentId: paymentEntity.id,
        },
        "Payment attempt declined: hold stays pending",
      );
    }
  },
};

async function completeCapturedPayment(params: {
  bookingId: string;
  razorpayOrderId: string;
  razorpayPaymentId: string;
  razorpaySignature: string;
}): Promise<boolean> {
  const { bookingId, razorpayOrderId, razorpayPaymentId, razorpaySignature } =
    params;

  let completed = false;

  await db.transaction(async (tx) => {
    const result = await tx
      .update(holds)
      .set({ status: "completed", updatedAt: new Date() })
      .where(and(eq(holds.bookingId, bookingId), eq(holds.status, "pending")))
      .returning({ amount: holds.amount });

    if (result.length === 0) {
      // Razorpay may already have captured this payment; the ids are what a
      // manual refund or reconciliation needs.
      logger.warn(
        { bookingId, razorpayOrderId, razorpayPaymentId },
        "completeCapturedPayment: hold not pending — skipping",
      );
      return;
    }
    completed = true;
    const amount = result[0].amount;

    await paymentRepository.markCapturedWithTx(
      tx,
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
    );

    await outboxRepository.createWithTx(tx, {
      topic: TOPICS.PAYMENT_COMPLETED,
      payload: {
        messageId: crypto.randomUUID(),
        bookingId,
        razorpayPaymentId,
        razorpayOrderId,
        amount,
        paidAt: new Date().toISOString(),
      },
    });
  });

  if (completed)
    logger.info({ bookingId, razorpayPaymentId }, "Payment completed");
  return completed;
}

export async function publishPaymentFailed(
  bookingId: string,
  reason:
    | "payment_declined"
    | "payment_cancelled"
    | "hold_expired"
    | "signature_mismatch",
): Promise<boolean> {
  let updated = false;

  await db.transaction(async (tx) => {
    const result = await tx
      .update(holds)
      .set({ status: "failed", updatedAt: new Date() })
      .where(and(eq(holds.bookingId, bookingId), eq(holds.status, "pending")))
      .returning({ bookingId: holds.bookingId });

    if (result.length === 0) {
      logger.warn(
        { bookingId, reason },
        "publishPaymentFailed: hold not pending — skipping",
      );
      return;
    }
    updated = true;

    await outboxRepository.createWithTx(tx, {
      topic: TOPICS.PAYMENT_FAILED,
      payload: {
        messageId: crypto.randomUUID(),
        bookingId,
        reason,
        failedAt: new Date().toISOString(),
      },
    });
  });

  return updated;
}
