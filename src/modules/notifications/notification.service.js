import { createHash, randomUUID } from "node:crypto";
import prisma from "../../lib/prisma.js";
import { env } from "../../config/env.js";
import { AppError } from "../../utils/AppError.js";
import { renderNotificationTemplate, renderPhysicalReleaseSms, renderReminderTemplate } from "./notification.templates.js";
import { normalizePhilippineMobileNumber } from "./simulatedSms.provider.js";

const PHILIPPINE_TIME_ZONE = "Asia/Manila";
const PHILIPPINE_OFFSET = "+08:00";
const PROCESSING_LEASE_MS = 10 * 60_000;
const PHYSICAL_RELEASE_SMS_TYPE = "PHYSICAL_RELEASE_COMPLETED";

export const notificationPublicSelect = {
  notificationId: true,
  beneficiaryId: true,
  scheduleId: true,
  distributionId: true,
  initiatedById: true,
  channel: true,
  message: true,
  notificationType: true,
  status: true,
  providerMode: true,
  providerReference: true,
  recipientMasked: true,
  simulated: true,
  attemptCount: true,
  lastErrorCode: true,
  scheduledFor: true,
  sentAt: true,
  failedAt: true,
  createdAt: true,
  updatedAt: true,
  beneficiary: {
    select: {
      contactNumber: true,
      barangayId: true,
    },
  },
  schedule: {
    select: {
      scheduleId: true,
      queueNumber: true,
      status: true,
      slot: {
        select: {
          slotStart: true,
          slotEnd: true,
          sessionLabel: true,
          location: true,
        },
      },
    },
  },
  distribution: {
    select: {
      distributionId: true,
      title: true,
      status: true,
      barangayId: true,
    },
  },
};

export const notificationDeliverySelect = {
  notificationId: true,
  beneficiaryId: true,
  scheduleId: true,
  distributionId: true,
  initiatedById: true,
  channel: true,
  message: true,
  notificationType: true,
  status: true,
  providerMode: true,
  simulated: true,
  lastErrorCode: true,
  processingToken: true,
  deliveryContextHash: true,
  beneficiary: { select: { contactNumber: true, barangayId: true } },
};

export const notificationScheduleContextSelect = {
  scheduleId: true,
  slotId: true,
  beneficiaryId: true,
  distributionId: true,
  queueNumber: true,
  status: true,
  beneficiary: {
    select: {
      beneficiaryId: true,
      barangayId: true,
      contactNumber: true,
      firstName: true,
      middleName: true,
      lastName: true,
      sitioPurok: true,
      status: true,
    },
  },
  slot: {
    select: {
      slotStart: true,
      slotEnd: true,
      sessionLabel: true,
      location: true,
    },
  },
  distribution: {
    select: {
      distributionId: true,
      title: true,
      location: true,
      status: true,
      barangayId: true,
    },
  },
  claim: {
    select: { claimStatus: true, releaseMethod: true, releasedAt: true },
  },
};

export function philippineTimestamp(value) {
  if (!value) return null;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: PHILIPPINE_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    fractionalSecondDigits: 3,
    hourCycle: "h23",
  }).formatToParts(value);
  const fields = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${fields.year}-${fields.month}-${fields.day}T${fields.hour}:${fields.minute}:${fields.second}.${fields.fractionalSecond}${PHILIPPINE_OFFSET}`;
}

export function maskRecipient(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const digits = value.replace(/\D/g, "");
  if (digits.length < 4) return "****";
  return `${"*".repeat(Math.min(8, digits.length - 4))}${digits.slice(-4)}`;
}

export function notificationToResponse(notification) {
  const { beneficiary, processingToken, deliveryContextHash, ...publicFields } = notification;
  return {
    ...publicFields,
    providerReference: notification.providerReference ?? null,
    recipientMasked: notification.recipientMasked ?? null,
    barangayId: beneficiary?.barangayId ?? notification.distribution?.barangayId ?? null,
    scheduledFor: philippineTimestamp(notification.scheduledFor),
    sentAt: philippineTimestamp(notification.sentAt),
    failedAt: philippineTimestamp(notification.failedAt),
    createdAt: philippineTimestamp(notification.createdAt),
    updatedAt: philippineTimestamp(notification.updatedAt),
    simulationDisclosure: notification.simulated ? "Simulation only; no real SMS was sent." : null,
    deliveryDisclosure: notification.simulated
      ? "Simulation only; no real SMS was sent."
      : "SimGate acceptance is not confirmation of delivery to the recipient. Check the gateway and receiving phone.",
  };
}

export function buildNotificationWhere(filters, barangayId) {
  return {
    ...(filters.beneficiaryId ? { beneficiaryId: filters.beneficiaryId } : {}),
    ...(filters.distributionId ? { distributionId: filters.distributionId } : {}),
    ...(filters.scheduleId ? { scheduleId: filters.scheduleId } : {}),
    ...(filters.channel ? { channel: filters.channel } : {}),
    ...(filters.notificationType ? { notificationType: filters.notificationType } : {}),
    ...(filters.status ? { status: filters.status } : {}),
    ...(filters.dateFrom || filters.dateTo ? {
      createdAt: {
        ...(filters.dateFrom ? { gte: filters.dateFrom } : {}),
        ...(filters.dateTo ? { lte: filters.dateTo } : {}),
      },
    } : {}),
    ...(barangayId ? { beneficiary: { is: { barangayId } } } : {}),
  };
}

export function notificationDeduplicationKey({ scheduleId, notificationType, message, scheduledFor, providerMode = env.smsProviderMode, deliveryContextHash }) {
  return createHash("sha256").update(JSON.stringify({
    scheduleId,
    notificationType,
    message,
    scheduledFor: scheduledFor?.toISOString() ?? null,
    ...(providerMode !== "SIMULATED" ? { providerMode } : {}),
    ...(deliveryContextHash ? { deliveryContextHash } : {}),
  })).digest("hex");
}

export function scheduleNotificationPreviewHash(row, contactNumber) {
  return createHash("sha256").update(JSON.stringify({
    scheduleId: row.scheduleId,
    notificationType: row.notificationType,
    message: row.message,
    recipient: normalizePhilippineMobileNumber(contactNumber),
    providerMode: row.providerMode,
    deliveryContextHash: row.deliveryContextHash,
  })).digest("hex");
}

export function notificationDeliveryContextHash(schedule, notificationType) {
  const { beneficiary, slot, distribution } = schedule;
  return createHash("sha256").update(JSON.stringify({
    notificationType, scheduleId: schedule.scheduleId, slotId: schedule.slotId ?? null,
    beneficiaryId: schedule.beneficiaryId, distributionId: schedule.distributionId,
    recipient: normalizePhilippineMobileNumber(beneficiary.contactNumber),
    beneficiaryName: [beneficiary.firstName, beneficiary.middleName, beneficiary.lastName].filter(Boolean).join(" "),
    barangayId: beneficiary.barangayId, serviceArea: beneficiary.sitioPurok ?? null,
    queueNumber: schedule.queueNumber,
    slotStart: new Date(slot.slotStart).toISOString(),
    slotEnd: slot.slotEnd ? new Date(slot.slotEnd).toISOString() : null,
    sessionLabel: slot.sessionLabel ?? null, location: slot.location ?? distribution.location,
    distributionTitle: distribution.title, distributionLocation: distribution.location,
    distributionBarangayId: distribution.barangayId,
  })).digest("hex");
}

export function assertNotificationDeliveryCurrent(notification, schedule, now = new Date()) {
  if (!notification.deliveryContextHash) throw new AppError(409, "NOTIFICATION_REVIEW_REQUIRED", "This notice has no saved delivery context. Review the current details and queue a new notice.");
  if (!schedule || schedule.beneficiaryId !== notification.beneficiaryId || schedule.distributionId !== notification.distributionId) {
    throw new AppError(409, "NOTIFICATION_CONTEXT_CHANGED", "The appointment is no longer available. Review the current details before queueing a new notice.");
  }
  assertNotificationLifecycle(schedule, notification.notificationType);
  if (notification.deliveryContextHash !== notificationDeliveryContextHash(schedule, notification.notificationType)
    || (["DISTRIBUTION_REMINDER", "DISTRIBUTION_OPENED"].includes(notification.notificationType)
      && (schedule.claim?.claimStatus === "CLAIMED" || new Date(schedule.slot.slotEnd) <= now))) {
    throw new AppError(409, "NOTIFICATION_CONTEXT_CHANGED", "The recipient or appointment changed. Review the current details before queueing a new notice.");
  }
}

export function notificationScheduledFor(notificationType, requestedSendAt, slotStart, now = new Date()) {
  if (notificationType !== "DISTRIBUTION_REMINDER") return now;
  const computed = requestedSendAt ?? new Date(
    slotStart.getTime() - env.distributionReminderLeadMinutes * 60 * 1_000,
  );
  if (computed > slotStart) {
    throw new AppError(400, "NOTIFICATION_DELAY_INVALID", "A reminder must run no later than its schedule time.");
  }
  if (computed.getTime() - now.getTime() > env.notificationMaxDelayDays * 86_400_000) {
    throw new AppError(400, "NOTIFICATION_DELAY_TOO_LONG", "The delayed reminder exceeds the configured maximum delay.");
  }
  return computed > now ? computed : now;
}

export function assertNotificationLifecycle(schedule, notificationType) {
  if (notificationType === "DISTRIBUTION_REMINDER" && !["DRAFT", "OPEN"].includes(schedule.distribution.status)) {
    throw new AppError(409, "NOTIFICATION_LIFECYCLE_INVALID", "Reminders require a draft or open distribution event.");
  }
  if (schedule.beneficiary.status !== "ACTIVE") {
    throw new AppError(409, "NOTIFICATION_BENEFICIARY_INACTIVE", "Notifications require an active beneficiary.");
  }
  if (notificationType === "SCHEDULE_CANCELLED" && schedule.status !== "CANCELLED") {
    throw new AppError(409, "NOTIFICATION_LIFECYCLE_INVALID", "A cancellation notice requires a cancelled schedule.");
  }
  if (
    ["SCHEDULE_CREATED", "SCHEDULE_UPDATED", "DISTRIBUTION_OPENED", "DISTRIBUTION_REMINDER"].includes(notificationType)
    && schedule.status !== "SCHEDULED"
  ) {
    throw new AppError(409, "NOTIFICATION_LIFECYCLE_INVALID", "This notification requires an active scheduled assignment.");
  }
  if (notificationType === "DISTRIBUTION_OPENED" && schedule.distribution.status !== "OPEN") {
    throw new AppError(409, "NOTIFICATION_LIFECYCLE_INVALID", "The distribution must be open before sending an opening notice.");
  }
  if (
    notificationType === "CLAIM_VERIFIED"
    && !["VERIFIED", "CLAIMED"].includes(schedule.claim?.claimStatus)
  ) {
    throw new AppError(409, "NOTIFICATION_LIFECYCLE_INVALID", "A verified-claim notice requires a verified or claimed record.");
  }
  if (notificationType === "BENEFIT_CREDITED_SIMULATED" && schedule.claim?.claimStatus !== "CLAIMED") {
    throw new AppError(409, "NOTIFICATION_LIFECYCLE_INVALID", "A simulated-credit notice requires a claimed record.");
  }
  if (notificationType === PHYSICAL_RELEASE_SMS_TYPE
    && (schedule.claim?.claimStatus !== "CLAIMED" || !schedule.claim.releasedAt
      || !["PHYSICAL_CASH", "PHYSICAL_GOODS"].includes(schedule.claim.releaseMethod))) {
    throw new AppError(409, "NOTIFICATION_LIFECYCLE_INVALID", "A release confirmation requires a recorded physical handover.");
  }
}

export function notificationRowFromSchedule(
  schedule,
  { notificationType, sendAt, initiatedById, messageTemplate, now = new Date() },
) {
  assertNotificationLifecycle(schedule, notificationType);
  const scheduledFor = notificationScheduledFor(
    notificationType,
    sendAt,
    schedule.slot.slotStart,
    now,
  );
  const templateContext = {
    distributionTitle: schedule.distribution.title,
    location: schedule.slot.location ?? schedule.distribution.location,
    slotStart: schedule.slot.slotStart,
    queueNumber: schedule.queueNumber,
    beneficiaryFirstName: schedule.beneficiary.firstName,
    beneficiaryMiddleName: schedule.beneficiary.middleName,
    beneficiaryLastName: schedule.beneficiary.lastName,
  };
  const message = messageTemplate
    ? renderReminderTemplate(messageTemplate, templateContext)
    : renderNotificationTemplate(notificationType, templateContext);
  return pendingSmsRow(schedule, { notificationType, initiatedById, scheduledFor, message });
}

function pendingSmsRow(schedule, { notificationType, initiatedById, scheduledFor, message }) {
  const deliveryContextHash = notificationDeliveryContextHash(schedule, notificationType);
  return {
    beneficiaryId: schedule.beneficiaryId,
    scheduleId: schedule.scheduleId,
    distributionId: schedule.distributionId,
    initiatedById,
    channel: "SMS",
    message,
    notificationType,
    status: "PENDING",
    providerMode: env.smsProviderMode,
    simulated: env.smsProviderMode === "SIMULATED",
    recipientMasked: maskRecipient(schedule.beneficiary.contactNumber),
    deliveryContextHash,
    scheduledFor,
    deduplicationKey: notificationDeduplicationKey({
      scheduleId: schedule.scheduleId,
      notificationType,
      message,
      deliveryContextHash,
      scheduledFor: notificationType === "DISTRIBUTION_REMINDER" ? scheduledFor : null,
    }),
  };
}

function notificationBeneficiaryName(beneficiary) {
  return [beneficiary.firstName, beneficiary.middleName, beneficiary.lastName]
    .filter(Boolean)
    .join(" ");
}

export function assistantReminderPreviewFromSchedules(
  schedules,
  { messageTemplate, initiatedById, now = new Date(), sendAt = now },
) {
  const deliverable = [];
  let invalidContactCount = 0;
  let completedClaimCount = 0;

  for (const schedule of schedules) {
    if (schedule.claim?.claimStatus === "CLAIMED") {
      completedClaimCount += 1;
    } else if (!normalizePhilippineMobileNumber(schedule.beneficiary.contactNumber)) {
      invalidContactCount += 1;
    } else {
      deliverable.push(schedule);
    }
  }

  const rows = deliverable.map((schedule) => notificationRowFromSchedule(schedule, {
    notificationType: "DISTRIBUTION_REMINDER",
    messageTemplate,
    sendAt,
    initiatedById,
    now,
  }));

  return {
    schedules: deliverable,
    checkedAt: now.toISOString(),
    previewHash: createHash("sha256").update(JSON.stringify(rows.map((row, index) => ({
      scheduleId: row.scheduleId,
      beneficiaryId: row.beneficiaryId,
      recipient: normalizePhilippineMobileNumber(deliverable[index].beneficiary.contactNumber),
      beneficiaryName: notificationBeneficiaryName(deliverable[index].beneficiary),
      serviceArea: deliverable[index].beneficiary.sitioPurok,
      queueNumber: deliverable[index].queueNumber,
      slotStart: deliverable[index].slot.slotStart,
      slotEnd: deliverable[index].slot.slotEnd,
      sessionLabel: deliverable[index].slot.sessionLabel,
      message: row.message,
      providerMode: row.providerMode,
      deliveryContextHash: row.deliveryContextHash,
    })))).digest("hex"),
    recipientCount: deliverable.length,
    excludedCount: invalidContactCount + completedClaimCount,
    excluded: { invalidContactCount, completedClaimCount },
    recipients: deliverable.map((schedule, index) => ({
      scheduleId: schedule.scheduleId,
      beneficiaryName: notificationBeneficiaryName(schedule.beneficiary),
      serviceArea: schedule.beneficiary.sitioPurok ?? null,
      recipientMasked: maskRecipient(schedule.beneficiary.contactNumber),
      queueNumber: schedule.queueNumber,
      sessionLabel: schedule.slot.sessionLabel,
      slotStart: philippineTimestamp(schedule.slot.slotStart),
      slotEnd: philippineTimestamp(schedule.slot.slotEnd),
      message: rows[index].message,
      scheduledFor: philippineTimestamp(rows[index].scheduledFor),
    })),
  };
}

export async function createNotificationRows(rows, database = prisma) {
  const notifications = [];
  const newlyCreated = [];
  for (const row of rows) {
    let notification = await database.notification.findUnique({
      where: { deduplicationKey: row.deduplicationKey },
      select: notificationPublicSelect,
    });
    if (!notification) {
      // ON CONFLICT keeps an interactive PostgreSQL transaction usable.
      const created = await database.notification.createMany({ data: [row], skipDuplicates: true });
      notification = await database.notification.findUniqueOrThrow({
        where: { deduplicationKey: row.deduplicationKey }, select: notificationPublicSelect,
      });
      if (created.count) newlyCreated.push(notification);
    }
    notifications.push(notification);
  }
  return { notifications, newlyCreated };
}

export async function recordDistributionOpeningNotices(distributionId, initiatedById, database, now = new Date()) {
  const schedules = await database.schedule.findMany({
    where: { distributionId, status: "SCHEDULED", beneficiary: { status: "ACTIVE" } },
    select: notificationScheduleContextSelect,
  });
  if (schedules.length === 0) return 0;
  const data = schedules.map((schedule) => notificationRowFromSchedule(schedule, {
    notificationType: "DISTRIBUTION_OPENED",
    initiatedById,
    now,
  }));
  const result = await database.notification.createMany({ data, skipDuplicates: true });
  return result.count;
}

export async function recordPhysicalReleaseSms(database, { scheduleId, initiatedById, amount, receiptNo, now }) {
  const schedule = await database.schedule.findUniqueOrThrow({
    where: { scheduleId },
    select: notificationScheduleContextSelect,
  });
  assertNotificationLifecycle(schedule, PHYSICAL_RELEASE_SMS_TYPE);
  await database.notification.createMany({
    data: [pendingSmsRow(schedule, {
      notificationType: PHYSICAL_RELEASE_SMS_TYPE,
      initiatedById,
      scheduledFor: now,
      message: renderPhysicalReleaseSms({ amount, receiptNo }),
    })],
    skipDuplicates: true,
  });
}

export function pendingAutomaticSmsNotices(database = prisma, now = new Date()) {
  return database.notification.findMany({
    where: {
      status: "PENDING",
      channel: "SMS",
      notificationType: { in: ["DISTRIBUTION_OPENED", PHYSICAL_RELEASE_SMS_TYPE] },
      scheduledFor: { lte: now },
      OR: [{ processingToken: null }, { processingStartedAt: { lt: new Date(now.getTime() - PROCESSING_LEASE_MS) } }],
    },
    select: { notificationId: true, scheduledFor: true },
    orderBy: [{ scheduledFor: "asc" }, { notificationId: "asc" }],
    take: 500,
  });
}

export async function getNotificationOrThrow(notificationId, barangayId, database = prisma) {
  const notification = await database.notification.findFirst({
    where: {
      notificationId,
      ...(barangayId ? { beneficiary: { is: { barangayId } } } : {}),
    },
    select: notificationPublicSelect,
  });
  if (!notification) {
    throw new AppError(404, "NOTIFICATION_NOT_FOUND", "Notification was not found.");
  }
  return notification;
}

export async function acquirePendingNotification(notificationId, database = prisma, now = new Date()) {
  const processingToken = randomUUID();
  const staleBefore = new Date(now.getTime() - PROCESSING_LEASE_MS);
  const claimed = await database.notification.updateMany({
    where: {
      notificationId,
      status: "PENDING",
      OR: [
        { processingToken: null },
        { processingStartedAt: { lt: staleBefore } },
      ],
    },
    data: {
      processingToken,
      processingStartedAt: now,
      attemptCount: { increment: 1 },
    },
  });
  if (claimed.count !== 1) return null;
  return database.notification.findUnique({
    where: { notificationId },
    select: notificationDeliverySelect,
  });
}

export function assertNotificationRetryable(notification) {
  if (notification.status !== "FAILED") {
    throw new AppError(409, "NOTIFICATION_NOT_RETRYABLE", "Only a failed notification may be manually retried.");
  }
  if (!notification.simulated && ["SIMGATE_SEND_STARTED", "SIMGATE_DELIVERY_UNCONFIRMED"].includes(notification.lastErrorCode)) {
    throw new AppError(409, "SMS_DELIVERY_UNCONFIRMED", "SimGate may already have accepted this SMS. Check its dashboard and the receiving phone before sending a new notice; retry is blocked to prevent duplicates.");
  }
  if (["NOTIFICATION_CONTEXT_CHANGED", "NOTIFICATION_REVIEW_REQUIRED"].includes(notification.lastErrorCode)) {
    throw new AppError(409, "NOTIFICATION_REVIEW_REQUIRED", "Review the current recipients and appointment, then queue a new notice. The old notice cannot be retried.");
  }
  if (["INVALID_RECIPIENT", "MISSING_RECIPIENT"].includes(notification.lastErrorCode)) {
    throw new AppError(409, "NOTIFICATION_CONTACT_REQUIRED", "Update the beneficiary's mobile number, then preview and queue a new notice.");
  }
}
