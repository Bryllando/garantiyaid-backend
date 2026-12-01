import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from "node:crypto";
import prisma from "../../lib/prisma.js";
import { env } from "../../config/env.js";
import { AppError } from "../../utils/AppError.js";
import { lockMobileSession } from "./mobile.service.js";

export const MOBILE_PUSH_CHANNEL_ID = "account-updates";

export function mobilePushConfigured() {
  return env.mobilePushMode === "EXPO" && Boolean(env.mobileAuthSecret)
    && /^[0-9a-fA-F]{64}$/.test(env.fieldEncryptionKey ?? "");
}

function requirePush() {
  if (!mobilePushConfigured()) {
    throw new AppError(503, "PUSH_UNAVAILABLE", "Phone alerts are not configured on this server. In-app notifications remain available.");
  }
}

// The keyed hash finds a physical device without storing or comparing the raw provider token.
function tokenHash(token) {
  return createHmac("sha256", env.mobileAuthSecret).update(`mobile-push-token:${token}`).digest("hex");
}

function tokenKey() {
  return Buffer.from(env.fieldEncryptionKey, "hex");
}

export function encryptPushToken(token, deviceId) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", tokenKey(), iv);
  cipher.setAAD(Buffer.from(`mobile-push-device:${deviceId}`));
  const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), ciphertext].map((part) => part.toString("base64url")).join(".");
}

export function decryptPushToken(value, deviceId) {
  const [iv, tag, ciphertext] = String(value).split(".").map((part) => Buffer.from(part, "base64url"));
  const decipher = createDecipheriv("aes-256-gcm", tokenKey(), iv);
  decipher.setAAD(Buffer.from(`mobile-push-device:${deviceId}`));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

// Never includes the token, its hash, or another session's details.
function publicDevice(device) {
  const status = !mobilePushConfigured() ? "unavailable" : !device ? "off" : device.disabledAt ? "invalid" : "on";
  return {
    configured: mobilePushConfigured(),
    status,
    enabled: status === "on",
    language: device?.language ?? null,
    updatedAt: device?.updatedAt?.toISOString() ?? null,
  };
}

const deviceSelect = { deviceId: true, language: true, disabledAt: true, updatedAt: true };

// Before the office links the phone account to a beneficiary record, the audit row names the phone account.
async function audit(database, account, action) {
  await database.auditLog.create({ data: {
    actorType: "BENEFICIARY", action,
    entityAffected: account.beneficiaryId ? "BENEFICIARY" : "MOBILE_ACCOUNT", recordId: account.beneficiaryId ?? account.accountId,
    details: { source: "MOBILE_APP", platform: "android" },
  } });
}

export async function getMobilePushDevice(session) {
  const device = await prisma.beneficiaryMobilePushDevice.findUnique({ where: { sessionId: session.sessionId }, select: deviceSelect });
  return publicDevice(device);
}

export async function registerMobilePushDevice(session, { token, platform, language }) {
  requirePush();
  const hash = tokenHash(token);
  try {
    return await prisma.$transaction(async (tx) => {
      const account = await lockMobileSession(tx, session);
      // One owner per physical device: moving the token here stops delivery to its previous session or account.
      const previous = await tx.beneficiaryMobilePushDevice.findUnique({
        where: { tokenHash: hash }, select: { deviceId: true, sessionId: true, accountId: true, account: { select: { link: { select: { beneficiaryId: true } } } } },
      });
      if (previous && previous.sessionId !== session.sessionId) {
        await tx.beneficiaryMobilePushDevice.delete({ where: { deviceId: previous.deviceId } });
        if (previous.accountId !== account.accountId) {
          await audit(tx, { accountId: previous.accountId, beneficiaryId: previous.account.link?.beneficiaryId ?? null }, "MOBILE_PUSH_DEVICE_REASSIGNED");
        }
      }
      const current = await tx.beneficiaryMobilePushDevice.findUnique({ where: { sessionId: session.sessionId }, select: { deviceId: true } });
      const deviceId = current?.deviceId ?? randomUUID();
      const data = { registrationId: randomUUID(), tokenHash: hash, tokenCiphertext: encryptPushToken(token, deviceId), platform, language, disabledAt: null, disabledReason: null };
      const device = current
        ? await tx.beneficiaryMobilePushDevice.update({ where: { deviceId }, data, select: deviceSelect })
        : await tx.beneficiaryMobilePushDevice.create({ data: { deviceId, accountId: account.accountId, sessionId: session.sessionId, ...data }, select: deviceSelect });
      await audit(tx, account, "MOBILE_PUSH_DEVICE_REGISTERED");
      return publicDevice(device);
    });
  } catch (error) {
    // Two sessions registering the same device at once: the loser retries against the saved owner.
    if (error.code === "P2002") throw new AppError(409, "PUSH_DEVICE_CHANGED", "This phone's alert registration changed. Try again.");
    throw error;
  }
}

export async function removeMobilePushDevice(session) {
  return prisma.$transaction(async (tx) => {
    const account = await lockMobileSession(tx, session);
    const removed = await tx.beneficiaryMobilePushDevice.deleteMany({ where: { sessionId: session.sessionId } });
    if (removed.count) await audit(tx, account, "MOBILE_PUSH_DEVICE_REMOVED");
    return publicDevice(null);
  });
}

// Only database rows are written here; the dispatcher sends them, so a slow push service never delays staff.
export async function queueMobilePushDeliveries(database, notifications, now = new Date()) {
  if (!mobilePushConfigured() || !notifications.length) return 0;
  const beneficiaryIds = [...new Set(notifications.map((row) => row.beneficiaryId))];
  const devices = await database.beneficiaryMobilePushDevice.findMany({
    where: {
      disabledAt: null,
      account: { verifiedAt: { not: null }, link: { status: "LINKED", beneficiaryId: { in: beneficiaryIds } } },
      session: { revokedAt: null, expiresAt: { gt: now }, authMode: env.mobileAuthMode },
    },
    select: { deviceId: true, account: { select: { link: { select: { beneficiaryId: true } } } } },
  });
  const data = notifications.flatMap((notification) => devices
    .filter((device) => device.account.link?.beneficiaryId === notification.beneficiaryId)
    .map((device) => ({ notificationId: notification.notificationId, deviceId: device.deviceId, nextAttemptAt: now })));
  if (!data.length) return 0;
  // The (notification, device) unique key prevents duplicate alerts from staff retries and replays.
  return (await database.beneficiaryMobilePushDelivery.createMany({ data, skipDuplicates: true })).count;
}
