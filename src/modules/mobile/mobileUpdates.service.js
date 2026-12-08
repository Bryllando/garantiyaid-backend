import { createHash } from "node:crypto";
import prisma from "../../lib/prisma.js";
import { publishBeneficiaryEvent } from "../../realtime/socket.js";
import { mobileNotificationMessage } from "./mobileNotifications.service.js";
import { queueMobilePushDeliveries } from "./mobilePush.service.js";

// Staff changes that concern a beneficiary reach the app three ways: an in-app notice in the notification history, a
// phone alert (only for phones that turned alerts on), and a live update to the open app over Socket.IO. Only people
// whose phone account the office linked are told. All of this runs after the staff change is saved and never fails
// the staff request.

import { pickupNoticeKey } from "../notifications/pickupNotices.service.js";

const noticeKey = (key) => createHash("sha256").update(`mobile-notice:${key}`).digest("hex");

function warn(event, error) {
  if (process.env.NODE_ENV !== "test") console.warn({ event, errorName: error?.name, errorCode: error?.code });
}

/** Silent refresh after a program or its responsible office changes. */
export async function publishProgramRefresh(where) {
  try {
    const enrollments = await prisma.enrollment.findMany({ where, select: { beneficiaryId: true }, distinct: ["beneficiaryId"] });
    for (const { beneficiaryId } of enrollments) publishBeneficiaryEvent(beneficiaryId, { type: "PROGRAM_UPDATED" });
  } catch (error) {
    warn("PROGRAM_MOBILE_REFRESH_FAILED", error);
  }
}

/**
 * @param {{ beneficiaryId: string, type: string, key: string, scheduleId?: string|null, distributionId?: string|null,
 *   claimId?: string|null }[]} updates  `key` names the event once; a replay with the same key adds no second notice.
 */
export async function notifyBeneficiaries(updates, database = prisma, now = new Date()) {
  try {
    const known = updates.filter((update) => update?.beneficiaryId && update.key && mobileNotificationMessage(update.type));
    if (!known.length) return 0;
    const linked = new Set((await database.mobileBeneficiaryAccount.findMany({
      where: { status: "LINKED", beneficiaryId: { in: [...new Set(known.map((update) => update.beneficiaryId))] } },
      select: { beneficiaryId: true },
    })).map((row) => row.beneficiaryId));
    const byKey = new Map();
    for (const update of known) {
      if (linked.has(update.beneficiaryId)) byKey.set(noticeKey(update.key), update);
    }
    if (!byKey.size) return 0;
    const keys = [...byKey.keys()];
    const existing = new Set((await database.notification.findMany({
      where: { deduplicationKey: { in: keys } }, select: { deduplicationKey: true },
    })).map((row) => row.deduplicationKey));
    const fresh = keys.filter((key) => !existing.has(key));
    if (!fresh.length) return 0;
    await database.notification.createMany({
      skipDuplicates: true,
      data: fresh.map((key) => {
        const update = byKey.get(key);
        return {
          beneficiaryId: update.beneficiaryId, scheduleId: update.scheduleId ?? null, distributionId: update.distributionId ?? null,
          channel: "IN_APP", notificationType: update.type, ...mobileNotificationMessage(update.type),
          status: "SENT", providerMode: "IN_APP", simulated: false, deduplicationKey: key, sentAt: now,
        };
      }),
    });
    const created = await database.notification.findMany({
      where: { deduplicationKey: { in: fresh }, channel: "IN_APP" },
      select: { notificationId: true, beneficiaryId: true, deduplicationKey: true },
    });
    try {
      await queueMobilePushDeliveries(database, created, now);
    } catch (error) {
      warn("MOBILE_PUSH_QUEUE_FAILED", error);
    }
    for (const row of created) {
      const update = byKey.get(row.deduplicationKey);
      publishBeneficiaryEvent(update.beneficiaryId, {
        type: update.type, notificationId: row.notificationId,
        claimId: update.claimId ?? null, distributionId: update.distributionId ?? null, scheduleId: update.scheduleId ?? null,
      });
    }
    return created.length;
  } catch (error) {
    warn("MOBILE_NOTICE_CREATE_FAILED", error);
    return 0;
  }
}

/** Publish the pickup notice saved with the staff action. */
export async function announceStoredPickupNotices(updates, database = prisma) {
  try {
    if (!updates.length) return 0;
    const byKey = new Map(updates.map(update => [pickupNoticeKey(update.type, update.key), update]));
    const notices = await database.notification.findMany({
      where: { deduplicationKey: { in: [...byKey.keys()] }, channel: "IN_APP" },
      select: { notificationId: true, beneficiaryId: true, scheduleId: true, deduplicationKey: true },
    });
    try {
      await queueMobilePushDeliveries(database, notices);
    } catch (error) {
      warn("MOBILE_PUSH_QUEUE_FAILED", error);
    }
    for (const notice of notices) {
      const { type, claimId, distributionId } = byKey.get(notice.deduplicationKey);
      publishBeneficiaryEvent(notice.beneficiaryId, { type, claimId, distributionId, scheduleId: notice.scheduleId, notificationId: notice.notificationId });
    }
    return notices.length;
  } catch (error) {
    warn("MOBILE_PICKUP_NOTICE_FAILED", error);
    return 0;
  }
}

/** Schedules become visible to the beneficiary once their distribution is open. */
export async function notifyScheduleChange(distributionId, change, scheduleId = null, database = prisma) {
  try {
    const distribution = await database.distribution.findUnique({ where: { distributionId }, select: { status: true, deliveryMode: true } });
    if (distribution?.status !== "OPEN") return 0;
    const schedules = await database.schedule.findMany({
      where: scheduleId ? { scheduleId, distributionId } : { distributionId, status: "SCHEDULED" },
      select: { scheduleId: true, beneficiaryId: true, status: true, updatedAt: true },
    });
    if (["PHYSICAL_CASH", "PHYSICAL_GOODS"].includes(distribution.deliveryMode)) {
      if (!["OPENED", "RESCHEDULED", "CANCELLED"].includes(change)) return 0;
      const type = { OPENED: "SCHEDULE_PUBLISHED", RESCHEDULED: "PICKUP_RESCHEDULED", CANCELLED: "PICKUP_CANCELLED" }[change];
      return announceStoredPickupNotices(schedules.map(schedule => ({
        type, distributionId, scheduleId: schedule.scheduleId,
        key: change === "OPENED" ? schedule.scheduleId : schedule.scheduleId + ":" + schedule.updatedAt.toISOString(),
      })), database);
    }
    return notifyBeneficiaries(schedules.map((schedule) => {
      const type = schedule.status === "CANCELLED" ? "SCHEDULE_CANCELLED"
        : ["RESCHEDULED", "REACTIVATED"].includes(change) ? "SCHEDULE_CHANGED" : "SCHEDULE_PUBLISHED";
      // A first publication is told once; each later change is told again.
      const key = type === "SCHEDULE_PUBLISHED" ? `SCHEDULE_PUBLISHED:${schedule.scheduleId}`
        : `${type}:${schedule.scheduleId}:${schedule.updatedAt.toISOString()}`;
      return { beneficiaryId: schedule.beneficiaryId, type, key, scheduleId: schedule.scheduleId, distributionId };
    }), database);
  } catch (error) {
    warn("MOBILE_SCHEDULE_NOTICE_FAILED", error);
    return 0;
  }
}
