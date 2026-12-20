import crypto from "crypto";

export const computePaymentSignature = (
  orderId: string,
  paymentId: string,
  secret: string,
): string =>
  crypto
    .createHmac("sha256", secret)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");

const timeSafeSignatureCompare = (
  expected: string,
  received: string,
): boolean => {
  const expectedBuffer = Buffer.from(expected, "utf-8");
  const receivedBuffer = Buffer.from(received, "utf-8");

  if (receivedBuffer.length !== expectedBuffer.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuffer, receivedBuffer);
};

export const verifyPaymentSignature = (
  orderId: string,
  paymentId: string,
  secret: string,
  receivedSignature: string,
): boolean => {
  const expectedSignature = computePaymentSignature(orderId, paymentId, secret);

  return timeSafeSignatureCompare(expectedSignature, receivedSignature);
};

export const verifyWebhookSignature = (
  rawBody: string,
  secret: string,
  signatureHeader: string,
): boolean => {
  const expected = crypto
    .createHmac("sha256", secret)
    .update(rawBody)
    .digest("hex");
  return timeSafeSignatureCompare(expected, signatureHeader);
};
