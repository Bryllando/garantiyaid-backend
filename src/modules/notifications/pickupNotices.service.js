import { createHash } from "node:crypto";
import { philippineTimestamp } from "./notification.service.js";

export const pickupNoticeKey = (type, key) => createHash("sha256").update("pickup:" + type + ":" + key).digest("hex");

export function pickupNotice({ beneficiaryId, distributionId, scheduleId, initiatedById, type, key, now, message, messageBs }) {
  return {
    beneficiaryId, distributionId, scheduleId, initiatedById, notificationType: type,
    channel: "IN_APP", status: "SENT", sentAt: now, message, messageBs,
    deduplicationKey: pickupNoticeKey(type, key),
  };
}

export async function recordPickupScheduleNotices(tx, distributionId, initiatedById, type, { scheduleId, now = new Date() } = {}) {
  const distribution = await tx.distribution.findFirst({
    where: { distributionId, status: "OPEN", deliveryMode: { in: ["PHYSICAL_CASH", "PHYSICAL_GOODS"] } },
    select: { title: true, deliveryMode: true, packageName: true, packageQuantity: true, packageUnit: true,
      program: { select: { programName: true } } },
  });
  if (!distribution || !["PHYSICAL_CASH", "PHYSICAL_GOODS"].includes(distribution.deliveryMode)) return;
  const allocations = await tx.distributionAllocation.findMany({
    where: { distributionId, allocationStatus: "ALLOCATED", enrollment: { status: "APPROVED" }, beneficiary: { status: "ACTIVE" } },
    select: { beneficiaryId: true, amount: true },
  });
  const amounts = new Map(allocations.map(row => [row.beneficiaryId, row.amount]));
  const schedules = await tx.schedule.findMany({
    where: { distributionId, ...(scheduleId && { scheduleId }),
      status: type === "PICKUP_CANCELLED" ? "CANCELLED" : "SCHEDULED", beneficiaryId: { in: [...amounts.keys()] } },
    select: { scheduleId: true, beneficiaryId: true, queueNumber: true, updatedAt: true,
      slot: { select: { slotStart: true, slotEnd: true, location: true } } },
  });
  const data = schedules.map(schedule => {
    const aid = distribution.deliveryMode === "PHYSICAL_CASH" ? `₱${amounts.get(schedule.beneficiaryId).toFixed(2)} cash`
      : [distribution.packageQuantity, distribution.packageUnit, distribution.packageName].filter(Boolean).join(" ") || "physical assistance";
    const title = `${distribution.program.programName} · ${distribution.title}`;
    const appointment = `${philippineTimestamp(schedule.slot.slotStart)} to ${philippineTimestamp(schedule.slot.slotEnd)} · ${schedule.slot.location} · Queue ${schedule.queueNumber}`;
    const cancelled = type === "PICKUP_CANCELLED";
    return pickupNotice({ ...schedule, distributionId, initiatedById, type, now,
      key: type === "SCHEDULE_PUBLISHED" ? schedule.scheduleId : `${schedule.scheduleId}:${schedule.updatedAt.toISOString()}`,
      message: cancelled ? `Pickup cancelled for ${title}. Contact your barangay office for assistance.`
        : `${title} · ${aid}. ${type === "PICKUP_RESCHEDULED" ? "Updated pickup" : "Pickup"} ${appointment}.`,
      messageBs: cancelled ? `Gikansela ang pickup para sa ${title}. Kontaka ang opisina sa barangay.`
        : `${title} · ${aid}. ${type === "PICKUP_RESCHEDULED" ? "Bag-ong iskedyul" : "Iskedyul"} ${appointment}.`,
    });
  });
  if (data.length) await tx.notification.createMany({ data, skipDuplicates: true });
}
