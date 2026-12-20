import { db } from "@/db";
import { logger } from "@/config/logger";
import { holds } from "./hold.table";
import { eq, lt, and } from "@ticketing/db";
import { publishPaymentFailed } from "./payment.service";

const INTERVAL_MS = 30_000;

let stopRequested = false;

export async function startExpiryJob(): Promise<void> {
  stopRequested = false;
  logger.info({ intervalMs: INTERVAL_MS }, "Hold expiry job started");

  while (!stopRequested) {
    await runExpiryCheck();
    await sleep(INTERVAL_MS);
  }

  logger.info("Hold expiry job stopped");
}

export function stopExpiryJob(): void {
  stopRequested = true;
}

export async function runExpiryCheck(): Promise<void> {
  try {
    const expired = await db
      .select()
      .from(holds)
      .where(and(eq(holds.status, "pending"), lt(holds.expiresAt, new Date())));

    if (expired.length === 0) return;

    let skipped = 0;
    for (const hold of expired) {
      const published = await publishPaymentFailed(
        hold.bookingId,
        "hold_expired",
      );
      if (!published) skipped++;
    }

    logger.info(
      { found: expired.length, failed: expired.length - skipped, skipped },
      "Expiry check complete",
    );
  } catch (err) {
    logger.error({ err }, "Expiry job cycle failed: will retry");
  }
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
