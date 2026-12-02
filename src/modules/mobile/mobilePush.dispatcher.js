import { randomUUID } from "node:crypto";
import prisma from "../../lib/prisma.js";
import { env } from "../../config/env.js";
import { MOBILE_PUSH_CHANNEL_ID, decryptPushToken, mobilePushConfigured } from "./mobilePush.service.js";
import { EXPO_MAX_MESSAGES, EXPO_MAX_RECEIPTS, PushProviderError, getExpoPushReceipts, sendExpoPushMessages } from "./mobilePush.expo.js";
import { BENEFICIARY_REMOVED_NOTICE } from "./mobileNotifications.service.js";

export const MOBILE_PUSH_MAX_ATTEMPTS = 3;
const LEASE_MS = 2 * 60_000;
const RETRY_BASE_MS = 30_000;
const RECEIPT_DELAY_MS = 15 * 60_000;
const RECEIPT_RETENTION_MS = 24 * 60 * 60_000;
const ALERT_MAX_AGE_MS = 24 * 60 * 60_000;
const HISTORY_RETENTION_MS = 30 * 24 * 60 * 60_000;
const retryAt = (attemptCount, now) => new Date(now.getTime() + RETRY_BASE_MS * 2 ** (attemptCount - 1));

// Lock-screen text is generic: no names, programs, amounts, places or staff notes.
const copy = {
  en: { title: "GarantiyAid", body: "You have a new account update. Open the app to view it." },
  bs: { title: "GarantiyAid", body: "Naa kay bag-ong update sa imong account. Ablihi ang app aron makita kini." },
};

export function mobilePushMessage(token, notificationId, language) {
  const text = copy[language] ?? copy.en;
  return {
    to: token, title: text.title, body: text.body,
    data: { kind: "garantiyaid.notification", notificationId },
    channelId: MOBILE_PUSH_CHANNEL_ID, priority: "high", ttl: 24 * 60 * 60,
  };
}

function blockReason(row, now) {
  const { device, notification } = row;
  if (device.disabledAt) return "DEVICE_DISABLED";
  const session = device.session;
  if (session.revokedAt || session.expiresAt <= now || session.authMode !== env.mobileAuthMode) return "SESSION_INACTIVE";
  const link = device.account.link;
  const archiveNotice = link?.beneficiary?.status === "ARCHIVED" && notification.notificationType === BENEFICIARY_REMOVED_NOTICE;
  if (!device.account.verifiedAt || link?.status !== "LINKED" || (link.beneficiary?.status !== "ACTIVE" && !archiveNotice)) return "ACCOUNT_INACTIVE";
  if (notification.beneficiaryId !== link.beneficiaryId) return "OWNER_CHANGED";
  if (notification.channel !== "IN_APP" || !["SENT", "READ"].includes(notification.status)) return "NOTIFICATION_UNAVAILABLE";
  if (notification.readAt) return "ALREADY_READ";
  if (row.createdAt.getTime() < now.getTime() - ALERT_MAX_AGE_MS) return "ALERT_EXPIRED";
  return null;
}

async function finish(database, deliveryId, processingToken, data) {
  await database.beneficiaryMobilePushDelivery.updateMany({
    where: { deliveryId, processingToken },
    data: { ...data, processingToken: null, processingStartedAt: null },
  });
}

async function disableDevice(database, deviceId, registrationId, reason, now) {
  // Older pre-migration sends have no registration snapshot; they cannot invalidate a current token.
  if (!registrationId) return false;
  const changed = await database.beneficiaryMobilePushDevice.updateMany({
    where: { deviceId, registrationId, disabledAt: null }, data: { disabledAt: now, disabledReason: reason },
  });
  if (!changed.count) return false;
  await database.beneficiaryMobilePushDelivery.updateMany({
    where: { deviceId, status: "PENDING", processingToken: null, device: { registrationId, disabledAt: { not: null } } },
    data: { status: "CANCELLED", lastErrorCode: reason },
  });
  return true;
}

// One claimed batch: send outside any database transaction, then record each result only if
// this dispatcher still owns the row. At-most-once: rows whose outcome is unknown are not resent.
export async function dispatchMobilePushes({ database = prisma, sender = sendExpoPushMessages, now = new Date(), limit = EXPO_MAX_MESSAGES } = {}) {
  const outcome = { claimed: 0, sent: 0, cancelled: 0, failed: 0, retrying: 0 };
  if (!mobilePushConfigured()) return outcome;
  const processingToken = randomUUID();
  const claimed = await database.$queryRaw`
    UPDATE "beneficiary_mobile_push_deliveries"
       SET "processing_token" = ${processingToken}::uuid, "processing_started_at" = ${now},
           "attempt_count" = "attempt_count" + 1, "updated_at" = ${now}
     WHERE "delivery_id" IN (
       SELECT "delivery_id" FROM "beneficiary_mobile_push_deliveries"
        WHERE "status" = 'PENDING' AND "processing_token" IS NULL AND "next_attempt_at" <= ${now}
          AND "attempt_count" < ${MOBILE_PUSH_MAX_ATTEMPTS}
        ORDER BY "next_attempt_at", "created_at"
        LIMIT ${Math.min(limit, EXPO_MAX_MESSAGES)}
        FOR UPDATE SKIP LOCKED)
    RETURNING "delivery_id"`;
  outcome.claimed = claimed.length;
  if (!claimed.length) return outcome;
  const rows = await database.beneficiaryMobilePushDelivery.findMany({
    where: { processingToken },
    select: {
      deliveryId: true, notificationId: true, attemptCount: true, createdAt: true,
      notification: { select: { beneficiaryId: true, notificationType: true, channel: true, status: true, readAt: true } },
      device: { select: {
        deviceId: true, registrationId: true, tokenCiphertext: true, language: true, disabledAt: true,
        session: { select: { revokedAt: true, expiresAt: true, authMode: true } },
        account: { select: { verifiedAt: true,
          link: { select: { status: true, beneficiaryId: true, beneficiary: { select: { status: true } } } } } },
      } },
    },
  });
  const ready = [];
  for (const row of rows) {
    const reason = blockReason(row, now);
    if (reason) {
      await finish(database, row.deliveryId, processingToken, { status: "CANCELLED", lastErrorCode: reason });
      outcome.cancelled += 1;
      continue;
    }
    let token;
    try { token = decryptPushToken(row.device.tokenCiphertext, row.device.deviceId); } catch { token = null; }
    if (!token) {
      await finish(database, row.deliveryId, processingToken, { status: "CANCELLED", lastErrorCode: "TOKEN_UNREADABLE" });
      await disableDevice(database, row.device.deviceId, row.device.registrationId, "TOKEN_UNREADABLE", now);
      outcome.cancelled += 1;
      continue;
    }
    ready.push({ row, message: mobilePushMessage(token, row.notificationId, row.device.language) });
  }
  if (!ready.length) return outcome;

  let tickets;
  try {
    tickets = await sender(ready.map((item) => item.message));
  } catch (error) {
    const code = error instanceof PushProviderError ? error.code : "PUSH_PROVIDER_ERROR";
    const retryable = error instanceof PushProviderError && error.retryable;
    for (const { row } of ready) {
      if (retryable && row.attemptCount < MOBILE_PUSH_MAX_ATTEMPTS) {
        await finish(database, row.deliveryId, processingToken, {
          lastErrorCode: code, nextAttemptAt: retryAt(row.attemptCount, now),
        });
        outcome.retrying += 1;
      } else {
        await finish(database, row.deliveryId, processingToken, { status: "FAILED", lastErrorCode: code });
        outcome.failed += 1;
      }
    }
    return outcome;
  }

  for (const [index, { row }] of ready.entries()) {
    const ticket = tickets[index];
    if (ticket.ok) {
      await finish(database, row.deliveryId, processingToken, {
        status: "SENT", sentAt: now, ticketId: ticket.ticketId, lastErrorCode: null, sentRegistrationId: row.device.registrationId,
        receiptCheckAfter: new Date(now.getTime() + RECEIPT_DELAY_MS),
      });
      outcome.sent += 1;
    } else if (ticket.errorCode === "MessageRateExceeded" && row.attemptCount < MOBILE_PUSH_MAX_ATTEMPTS) {
      await finish(database, row.deliveryId, processingToken, { status: "PENDING", lastErrorCode: "PUSH_MessageRateExceeded", nextAttemptAt: retryAt(row.attemptCount, now) });
      outcome.retrying += 1;
    } else {
      await finish(database, row.deliveryId, processingToken, { status: "FAILED", lastErrorCode: `PUSH_${ticket.errorCode}`.slice(0, 50) });
      if (ticket.errorCode === "DeviceNotRegistered") await disableDevice(database, row.device.deviceId, row.device.registrationId, "DEVICE_NOT_REGISTERED", now);
      outcome.failed += 1;
    }
  }
  return outcome;
}

// Expo receipts arrive later and report tokens the phone no longer accepts.
export async function checkMobilePushReceipts({ database = prisma, fetchReceipts = getExpoPushReceipts, now = new Date() } = {}) {
  const outcome = { checked: 0, delivered: 0, errors: 0, invalidDevices: 0, retrying: 0 };
  if (!mobilePushConfigured()) return outcome;
  const processingToken = randomUUID();
  const claimed = await database.$queryRaw`
    UPDATE "beneficiary_mobile_push_deliveries"
       SET "processing_token" = ${processingToken}::uuid, "processing_started_at" = ${now}, "updated_at" = ${now}
     WHERE "delivery_id" IN (
       SELECT "delivery_id" FROM "beneficiary_mobile_push_deliveries"
        WHERE "status" = 'SENT' AND "receipt_status" IS NULL AND "ticket_id" IS NOT NULL
          AND "receipt_check_after" <= ${now}
          AND ("processing_token" IS NULL OR "processing_started_at" < ${new Date(now.getTime() - LEASE_MS)})
        ORDER BY "receipt_check_after"
        LIMIT ${EXPO_MAX_RECEIPTS}
        FOR UPDATE SKIP LOCKED)
    RETURNING "delivery_id", "ticket_id", "device_id", "sent_at", "sent_registration_id", "attempt_count"`;
  if (!claimed.length) return outcome;
  const later = new Date(now.getTime() + RECEIPT_DELAY_MS);
  let receipts;
  try {
    receipts = await fetchReceipts(claimed.map((row) => row.ticket_id));
  } catch {
    for (const row of claimed) await finish(database, row.delivery_id, processingToken, { receiptCheckAfter: later });
    return outcome;
  }
  for (const row of claimed) {
    const receipt = receipts.get(row.ticket_id);
    outcome.checked += 1;
    if (!receipt) {
      // Expo keeps receipts for 24 hours; after that the outcome is unknown rather than failed.
      const expired = new Date(row.sent_at).getTime() < now.getTime() - RECEIPT_RETENTION_MS;
      await finish(database, row.delivery_id, processingToken, expired ? { receiptStatus: "UNAVAILABLE" } : { receiptCheckAfter: later });
    } else if (receipt.ok) {
      await finish(database, row.delivery_id, processingToken, { receiptStatus: "OK" });
      outcome.delivered += 1;
    } else if (receipt.errorCode === "MessageRateExceeded" && row.attempt_count < MOBILE_PUSH_MAX_ATTEMPTS) {
      // Expo accepted the request but the device provider rejected delivery; retry only this alert.
      await finish(database, row.delivery_id, processingToken, {
        status: "PENDING", nextAttemptAt: retryAt(row.attempt_count, now), lastErrorCode: "PUSH_MessageRateExceeded",
        ticketId: null, sentAt: null, sentRegistrationId: null, receiptCheckAfter: null, receiptStatus: null,
      });
      outcome.retrying += 1;
    } else {
      await finish(database, row.delivery_id, processingToken, { receiptStatus: "ERROR", lastErrorCode: `PUSH_${receipt.errorCode}`.slice(0, 50) });
      if (receipt.errorCode === "DeviceNotRegistered") {
        if (await disableDevice(database, row.device_id, row.sent_registration_id, "DEVICE_NOT_REGISTERED", now)) outcome.invalidDevices += 1;
      }
      outcome.errors += 1;
    }
  }
  return outcome;
}

// Housekeeping: unknown in-flight sends are failed (not resent), and inactive sessions lose their tokens.
export async function sweepMobilePushes({ database = prisma, now = new Date() } = {}) {
  const stale = await database.beneficiaryMobilePushDelivery.updateMany({
    where: { status: "PENDING", processingToken: { not: null }, processingStartedAt: { lt: new Date(now.getTime() - LEASE_MS) } },
    data: { status: "FAILED", lastErrorCode: "PUSH_RESULT_UNKNOWN", processingToken: null, processingStartedAt: null },
  });
  const exhausted = await database.beneficiaryMobilePushDelivery.updateMany({
    where: { status: "PENDING", processingToken: null, attemptCount: { gte: MOBILE_PUSH_MAX_ATTEMPTS } },
    data: { status: "FAILED", lastErrorCode: "PUSH_ATTEMPTS_EXHAUSTED" },
  });
  const inactiveDevices = await database.beneficiaryMobilePushDevice.deleteMany({
    where: { session: { OR: [{ revokedAt: { not: null } }, { expiresAt: { lte: now } }] } },
  });
  const oldHistory = await database.beneficiaryMobilePushDelivery.deleteMany({
    where: { status: { not: "PENDING" }, updatedAt: { lt: new Date(now.getTime() - HISTORY_RETENTION_MS) } },
  });
  return { stale: stale.count, exhausted: exhausted.count, inactiveDevices: inactiveDevices.count, oldHistory: oldHistory.count };
}
