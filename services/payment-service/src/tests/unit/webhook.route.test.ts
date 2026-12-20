vi.mock("@/config/logger", async () => {
  const { createLogger } = await import("@ticketing/common");
  return {
    logger: createLogger({
      name: "payment-service",
      level: "fatal",
      destination: { write: () => {} },
    }),
  };
});

vi.mock("@/config/env", () => ({
  env: {
    NODE_ENV: "test",
    PORT: 4007,
    DATABASE_URL: "postgres://test:test@localhost:5432/test",
    JWT_PUBLIC_KEY: "test-key",
    KAFKA_BROKERS: "localhost:9092",
    RAZORPAY_KEY_ID: "rzp_test_dummy",
    RAZORPAY_KEY_SECRET: "dummy_key_secret",
    RAZORPAY_WEBHOOK_SECRET: "dummy_webhook_secret",
    LOG_LEVEL: "fatal",
  },
}));

vi.mock("@/payment/payment.repository", () => ({
  paymentRepository: {
    findByOrderId: vi.fn().mockResolvedValue(undefined),
    createWithTx: vi.fn(),
    markCapturedWithTx: vi.fn(),
  },
}));

import crypto from "crypto";
import request from "supertest";
import { createApp } from "@/app";
import { paymentRepository } from "@/payment/payment.repository";

const WEBHOOK_SECRET = "dummy_webhook_secret";
const app = createApp();

const rawBody = JSON.stringify({
  event: "payment.captured",
  payload: { payment: { entity: { id: "pay_1", order_id: "order_1" } } },
});
const sign = (body: string) =>
  crypto.createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex");

const postWebhook = (signature?: string) => {
  const req = request(app)
    .post("/payments/webhook")
    .set("Content-Type", "application/json");
  if (signature !== undefined) req.set("x-razorpay-signature", signature);
  return req.send(rawBody);
};

describe("POST /payments/webhook — signature header handling", () => {
  it("accepts a correctly signed webhook and passes the full header through", async () => {
    const res = await postWebhook(sign(rawBody));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true });
    expect(paymentRepository.findByOrderId).toHaveBeenCalledWith("order_1");
  });

  it("rejects a request with no signature header with 400, not 500", async () => {
    const res = await postWebhook();

    expect(res.status).toBe(400);
    expect(paymentRepository.findByOrderId).not.toHaveBeenCalled();
  });

  it("rejects an empty signature header with 400", async () => {
    const res = await postWebhook("");

    expect(res.status).toBe(400);
    expect(paymentRepository.findByOrderId).not.toHaveBeenCalled();
  });

  it("rejects a wrong signature of the correct length with 400", async () => {
    const res = await postWebhook(sign(rawBody + "tampered"));

    expect(res.status).toBe(400);
    expect(paymentRepository.findByOrderId).not.toHaveBeenCalled();
  });

  it("rejects a wrong-length signature with 400, not 500", async () => {
    const res = await postWebhook("abc123");

    expect(res.status).toBe(400);
    expect(paymentRepository.findByOrderId).not.toHaveBeenCalled();
  });
});
