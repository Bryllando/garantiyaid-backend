import prisma from "../../lib/prisma.js";
import { env } from "../../config/env.js";
import { publishRealtimeEvent } from "../../realtime/socket.js";
import { OFFICE_STAFF_ROLES } from "../offices/office.policy.js";

export const staffNotificationSelect = {
  notificationId: true,
  notificationType: true,
  title: true,
  message: true,
  targetPath: true,
  readAt: true,
  createdAt: true,
  emailProviderMode: true,
  emailRecipient: true,
  emailStatus: true,
  emailSentAt: true,
  emailFailedAt: true,
};

export const staffNotificationDeliverySelect = {
  ...staffNotificationSelect,
  userId: true,
  emailProviderReference: true,
  emailAttemptCount: true,
  emailLastErrorCode: true,
  emailProcessingToken: true,
  emailProcessingStartedAt: true,
};

export function maskEmailAddress(email) {
  if (typeof email !== "string" || !email.includes("@")) return null;
  const [local, domain] = email.split("@");
  return `${local.slice(0, 1)}${"*".repeat(Math.min(5, Math.max(2, local.length - 1)))}@${domain}`;
}

export function emailDeliveryToResponse(notification) {
  const configured = ["GMAIL_API", "BREVO_API"].includes(notification?.emailProviderMode);
  return {
    configured,
    provider: notification?.emailProviderMode ?? env.emailProviderMode,
    status: configured ? (notification?.emailStatus ?? "PENDING") : "DISABLED",
    recipientMasked: maskEmailAddress(notification?.emailRecipient),
    sentAt: notification?.emailSentAt?.toISOString() ?? null,
    failedAt: notification?.emailFailedAt?.toISOString() ?? null,
  };
}

export function staffNotificationToResponse(notification) {
  const {
    userId,
    emailProviderMode,
    emailRecipient,
    emailStatus,
    emailProviderReference,
    emailAttemptCount,
    emailLastErrorCode,
    emailProcessingToken,
    emailProcessingStartedAt,
    emailSentAt,
    emailFailedAt,
    ...publicFields
  } = notification;
  return {
    ...publicFields,
    readAt: notification.readAt?.toISOString() ?? null,
    createdAt: notification.createdAt.toISOString(),
    ...(emailRecipient ? { emailDelivery: emailDeliveryToResponse(notification) } : {}),
  };
}

export async function listStaffEmailDeliveries(userId, database = prisma) {
  const notifications = await database.staffNotification.findMany({
    where: { userId, notificationType: { startsWith: "SECURITY_" }, emailRecipient: { not: null } },
    select: staffNotificationSelect,
    orderBy: [{ createdAt: "desc" }, { notificationId: "desc" }],
    take: 20,
  });
  return notifications.map(staffNotificationToResponse);
}

function safeTargetPath(targetPath) {
  if (targetPath == null) return null;
  if (!targetPath.startsWith("/") || targetPath.startsWith("//")) {
    throw new TypeError("Staff notification targetPath must be an internal application path.");
  }
  return targetPath;
}

export async function createStaffNotification(notification, database = prisma) {
  const emailRecipient = notification.emailRecipient?.trim().toLowerCase() ?? null;
  const data = {
    userId: notification.userId,
    notificationType: notification.notificationType,
    title: notification.title,
    message: notification.message,
    targetPath: safeTargetPath(notification.targetPath),
    deduplicationKey: notification.deduplicationKey ?? null,
    ...(emailRecipient ? {
      emailProviderMode: env.emailProviderMode,
      emailRecipient,
      emailStatus: ["GMAIL_API", "BREVO_API"].includes(env.emailProviderMode) ? "PENDING" : "NOT_REQUESTED",
    } : {}),
  };
  if (!data.deduplicationKey) {
    return database.staffNotification.create({ data, select: staffNotificationDeliverySelect });
  }
  return database.staffNotification.upsert({
    where: {
      userId_deduplicationKey: {
        userId: data.userId,
        deduplicationKey: data.deduplicationKey,
      },
    },
    create: data,
    update: {},
    select: staffNotificationDeliverySelect,
  });
}

export function publishStaffNotificationCreated(notification, publish = publishRealtimeEvent) {
  return publish("staff.notification.created", {
    userId: notification.userId,
    data: {
      notificationId: notification.notificationId,
      createdAt: notification.createdAt,
    },
  });
}

export async function createStaffScopeNotifications({
  barangayId,
  officeId,
  distributionId,
  notificationType,
  title,
  message,
  targetPaths,
  deduplicationKey,
}, database = prisma) {
  if (distributionId && officeId === undefined) {
    const distribution = await database.distribution.findUnique({
      where: { distributionId },
      select: { program: { select: { officeId: true } } },
    });
    officeId = distribution?.program?.officeId;
  }
  const users = await database.user.findMany({
    where: {
      isActive: true,
      archivedAt: null,
      OR: [
        { role: "SYSTEM_ADMIN" },
        ...(officeId
          ? [{ role: { in: OFFICE_STAFF_ROLES.filter(role => targetPaths[role]) }, officeId }]
          : [{ role: "DSWD_STAFF" }]),
        ...(barangayId ? [{ role: "BARANGAY_FACILITATOR", barangayId }] : []),
      ],
    },
    select: { userId: true, role: true },
  });
  return Promise.all(users.map(async (user) => ({
    userId: user.userId,
    notification: await createStaffNotification({
      userId: user.userId,
      notificationType,
      title,
      message,
      targetPath: targetPaths[user.role],
      deduplicationKey,
    }, database),
  })));
}

export async function notifyStaffScope(input, { database = prisma, publish = publishRealtimeEvent } = {}) {
  const created = await createStaffScopeNotifications(input, database);
  await Promise.all(created.map(({ userId, notification }) => publishStaffNotificationCreated(
    { ...notification, userId },
    publish,
  )));
  return created.map(({ notification }) => notification);
}
