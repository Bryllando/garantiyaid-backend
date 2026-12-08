import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import app from "../src/app.js";
import prisma from "../src/lib/prisma.js";
import { env } from "../src/config/env.js";
import { enqueueAssistantDistributionReminder, enqueueScheduleNotification } from "../src/modules/notifications/notification.controller.js";
import {
  distributionNotificationRoutes,
  scheduleNotificationRoutes,
} from "../src/modules/notifications/notification.routes.js";
import notificationRoutes from "../src/modules/notifications/notification.routes.js";
import {
  assistantReminderEnqueueSchema,
  assistantReminderPreviewSchema,
  distributionNotificationEnqueueSchema,
  notificationListQuerySchema,
  scheduleNotificationEnqueueSchema,
  scheduleNotificationPreviewSchema,
} from "../src/modules/notifications/notification.schemas.js";
import {
  assertNotificationBarangayAccess,
  assertNotificationRetryAllowed,
  assertNotificationTypeAllowed,
  resolveNotificationBarangay,
} from "../src/modules/notifications/notification.policy.js";
import {
  assistantReminderPreviewFromSchedules,
  buildNotificationWhere,
  assertNotificationRetryable,
  createNotificationRows,
  maskRecipient,
  notificationDeduplicationKey,
  notificationPublicSelect,
  notificationRowFromSchedule,
  notificationDeliveryContextHash,
  pendingAutomaticSmsNotices,
  recordPhysicalReleaseSms,
  scheduleNotificationPreviewHash,
  notificationScheduledFor,
  notificationToResponse,
} from "../src/modules/notifications/notification.service.js";
import {
  MAX_SMS_MESSAGE_LENGTH,
  NOTIFICATION_TYPES,
  renderNotificationTemplate,
  renderReminderTemplate,
} from "../src/modules/notifications/notification.templates.js";
import {
  createSimulatedSmsProvider,
  normalizePhilippineMobileNumber,
  simulatedProviderReference,
} from "../src/modules/notifications/simulatedSms.provider.js";
import {
  enqueueNotificationJobs,
  notificationQueueHealth,
  notificationJobId,
  notificationJobOptions,
} from "../src/queues/notification.queue.js";
import {
  assertIdempotencyRequestMatches,
  idempotencyRequestHash,
  requireIdempotencyKey,
} from "../src/utils/idempotency.js";
import { REALTIME_EVENT_NAMES, sanitizeRealtimePayload } from "../src/realtime/socket.js";
import { sanitizeAuditDetails } from "../src/modules/audit/audit.service.js";
import {
  processNotificationJob,
  markExhaustedNotificationJob,
  RetryableSimulatedSmsError,
} from "../src/workers/notification.processor.js";
import {
  deliverNotificationRelayMessage,
  notificationRelayEnvelope,
} from "../src/realtime/notification.relay.js";
import {
  createRedisConnection,
  createRedisErrorReporter,
  redisConnectionErrorDetails,
  redisTcpKeepAliveDelay,
} from "../src/lib/redis.js";

const notificationId = "11111111-1111-4111-8111-111111111111";
const scheduleId = "22222222-2222-4222-8222-222222222222";
const distributionId = "33333333-3333-4333-8333-333333333333";
const beneficiaryId = "44444444-4444-4444-8444-444444444444";
const barangayA = "55555555-5555-4555-8555-555555555555";
const barangayB = "66666666-6666-4666-8666-666666666666";
const userId = "77777777-7777-4777-8777-777777777777";
const slotStart = new Date("2099-08-20T01:00:00.000Z");
const ignoreNotificationLifecycle = async () => true;

function schedule(overrides = {}) {
  return {
    scheduleId,
    beneficiaryId,
    distributionId,
    queueNumber: 12,
    status: "SCHEDULED",
    beneficiary: {
      beneficiaryId,
      barangayId: barangayA,
      contactNumber: "09171234567",
      firstName: "Maria",
      middleName: null,
      lastName: "Santos",
      sitioPurok: "Sitio Riverside",
      status: "ACTIVE",
    },
    slot: {
      slotStart,
      slotEnd: new Date("2099-08-20T01:30:00.000Z"),
    },
    distribution: {
      distributionId,
      title: "Emergency Cash Assistance",
      location: "Barangay Hall",
      status: "OPEN",
      barangayId: barangayA,
    },
    claim: null,
    ...overrides,
  };
}

test("Phase 9 schemas validate UUIDs, filters, dates, types, batches, and delayed reminders", () => {
  const parsed = notificationListQuerySchema.parse({
    page: "2",
    pageSize: "25",
    beneficiaryId,
    distributionId,
    scheduleId,
    channel: "sms",
    notificationType: "schedule_created",
    status: "pending",
    dateFrom: "2026-08-01",
    dateTo: "2026-08-31",
  });
  assert.equal(parsed.page, 2);
  assert.equal(parsed.channel, "SMS");
  assert.equal(parsed.dateFrom.toISOString(), "2026-07-31T16:00:00.000Z");
  assert.equal(parsed.dateTo.toISOString(), "2026-08-31T15:59:59.999Z");
  assert.equal(notificationListQuerySchema.safeParse({ page: 0 }).success, false);
  assert.equal(notificationListQuerySchema.safeParse({ pageSize: 101 }).success, false);
  assert.equal(notificationListQuerySchema.safeParse({ status: "UNKNOWN" }).success, false);
  assert.equal(notificationListQuerySchema.safeParse({ beneficiaryId: "bad" }).success, false);
  assert.equal(notificationListQuerySchema.safeParse({ dateFrom: "bad" }).success, false);
  assert.equal(distributionNotificationEnqueueSchema.safeParse({
    notificationType: "DISTRIBUTION_REMINDER",
    scheduleIds: [scheduleId, scheduleId],
  }).success, false);
  assert.equal(distributionNotificationEnqueueSchema.safeParse({
    notificationType: "SCHEDULE_CREATED",
    scheduleIds: Array.from({ length: 101 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`),
  }).success, false);
  assert.equal(scheduleNotificationEnqueueSchema.safeParse({
    notificationType: "SCHEDULE_CREATED",
    sendAt: "2099-08-19T10:00:00+08:00",
  }).success, false);
});

test("assistant reminders validate controlled templates and preview only eligible recipients", () => {
  const messageTemplate = "Hello {beneficiary}. {distribution} is on {date} at {time}, {location}. Queue {queue}.";
  const parsed = assistantReminderPreviewSchema.parse({
    serviceArea: " Sitio Riverside ",
    messageTemplate,
    sendAt: "2099-08-19T10:00:00+08:00",
  });
  assert.equal(parsed.serviceArea, "Sitio Riverside");
  assert.equal(assistantReminderPreviewSchema.safeParse({ messageTemplate: "<b>Unsafe</b> reminder" }).success, false);
  assert.equal(assistantReminderPreviewSchema.safeParse({ messageTemplate: "Unknown {secret} placeholder" }).success, false);
  assert.equal(assistantReminderEnqueueSchema.safeParse({
    messageTemplate,
    expectedRecipientCount: 1,
    expectedPreviewHash: "a".repeat(64),
    confirmed: false,
  }).success, false);

  const invalidContact = schedule({
    scheduleId: "88888888-8888-4888-8888-888888888888",
    beneficiary: { ...schedule().beneficiary, beneficiaryId: "99999999-9999-4999-8999-999999999999", contactNumber: "123" },
  });
  const completedClaim = schedule({
    scheduleId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    beneficiary: { ...schedule().beneficiary, beneficiaryId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
    claim: { claimStatus: "CLAIMED" },
  });
  const preview = assistantReminderPreviewFromSchedules(
    [schedule(), invalidContact, completedClaim],
    { messageTemplate, sendAt: parsed.sendAt, initiatedById: userId, now: new Date("2099-08-01T00:00:00.000Z") },
  );
  assert.equal(preview.recipientCount, 1);
  assert.match(preview.previewHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(preview.excluded, { invalidContactCount: 1, completedClaimCount: 1 });
  assert.equal(preview.recipients[0].beneficiaryName, "Maria Santos");
  assert.match(preview.recipients[0].message, /Maria Santos/);
  assert.equal(renderReminderTemplate(messageTemplate, {
    distributionTitle: "Emergency Cash Assistance",
    location: "Barangay Hall",
    slotStart,
    queueNumber: 12,
    beneficiaryFirstName: "Maria",
    beneficiaryLastName: "Santos",
  }).includes("{beneficiary}"), false);
});

test("assistant queue-now preview uses the server clock and exposes verified queue time", () => {
  const now = new Date("2099-08-01T00:00:00.000Z");
  const preview = assistantReminderPreviewFromSchedules([schedule()], {
    messageTemplate: "Please bring your QR credential.", initiatedById: userId, now,
  });
  assert.equal(preview.checkedAt, now.toISOString());
  assert.equal(new Date(preview.recipients[0].scheduledFor).toISOString(), now.toISOString());
  const scheduled = assistantReminderPreviewFromSchedules([schedule()], {
    messageTemplate: "Please bring your QR credential.", initiatedById: userId, now,
    sendAt: new Date("2099-08-19T01:00:00.000Z"),
  });
  assert.equal(new Date(scheduled.recipients[0].scheduledFor).toISOString(), "2099-08-19T01:00:00.000Z");
  for (const status of ["CANCELLED", "CLOSED"]) assert.throws(() => assistantReminderPreviewFromSchedules([
    schedule({ distribution: { ...schedule().distribution, status } }),
  ], { messageTemplate: "Please bring your QR credential.", initiatedById: userId, now }), { code: "NOTIFICATION_LIFECYCLE_INVALID" });
});

test("reminder approval hash detects recipient and schedule changes even with a fixed message", () => {
  const options = { messageTemplate: "Please bring your QR credential.", initiatedById: userId };
  const hash = (row) => assistantReminderPreviewFromSchedules([row], options).previewHash;
  const original = schedule();
  for (const changed of [
    { ...original, beneficiary: { ...original.beneficiary, contactNumber: "09187654321" } },
    { ...original, beneficiary: { ...original.beneficiary, firstName: "Changed" } },
    { ...original, beneficiary: { ...original.beneficiary, sitioPurok: "Other area" } },
    { ...original, queueNumber: 13 },
    { ...original, slot: { ...original.slot, slotStart: new Date("2099-08-20T02:00:00Z") } },
  ]) assert.notEqual(hash(original), hash(changed));
  assert.equal(hash(original), hash(original));
});

test("assistant confirmation revalidates live recipients and facilitator scope before writing", async (t) => {
  function stub(target, name, implementation) {
    const original = target[name];
    const replacement = t.mock.fn(implementation);
    target[name] = replacement;
    t.after(() => { target[name] = original; });
    return replacement;
  }
  const original = schedule();
  let current = [original];
  const body = { messageTemplate: "Please bring your QR credential." };
  const approved = assistantReminderPreviewFromSchedules(current, { ...body, initiatedById: userId });
  const payload = { ...body, expectedRecipientCount: approved.recipientCount, expectedPreviewHash: approved.previewHash };
  const req = {
    auth: { userId }, staffUser: { role: "BARANGAY_FACILITATOR", barangayId: barangayA },
    validatedParams: { distributionId }, validatedBody: { ...payload, approvalId: notificationId, confirmed: true },
    get: () => notificationId,
  };
  stub(prisma.distribution, 'findUnique', async () => ({ ...original.distribution, barangayId: barangayA }));
  stub(prisma.schedule, 'findMany', async () => current);
  stub(prisma.idempotencyRecord, 'findUnique', async () => ({
    requestHash: idempotencyRequestHash(payload), responseStatus: 200,
    expiresAt: new Date(Date.now() + 3600_000),
    responseBody: { approvalExpiresAt: new Date(Date.now() + 900_000).toISOString(), preview: approved },
  }));
  const transaction = stub(prisma, '$transaction', async (callback) => callback(prisma));
  const writes = stub(prisma.notification, 'createMany', async () => { throw new Error('Unexpected write'); });
  const invoke = () => new Promise((resolve, reject) => enqueueAssistantDistributionReminder(req, { status() { return this }, json: resolve, set() {} }, reject));
  current = [];
  await assert.rejects(invoke(), { code: 'NOTIFICATION_BATCH_EMPTY' });
  current = [original, { ...original, scheduleId: barangayB }];
  await assert.rejects(invoke(), { code: 'NOTIFICATION_PREVIEW_CHANGED' });
  current = [{ ...original, beneficiary: { ...original.beneficiary, contactNumber: '09187654321' } }];
  await assert.rejects(invoke(), { code: 'NOTIFICATION_PREVIEW_CHANGED' });
  const previousTransactions = transaction.mock.callCount();
  req.staffUser.barangayId = barangayB;
  await assert.rejects(invoke(), { code: 'FORBIDDEN' });
  assert.equal(transaction.mock.callCount(), previousTransactions);
  assert.equal(writes.mock.callCount(), 0);
});

test("confirming a notice for an invalid number records one failure and alerts staff without queueing", async (t) => {
  function stub(object, key, impl) {
    const original = object[key];
    object[key] = impl;
    t.after(() => { object[key] = original; });
  }
  const record = schedule();
  record.beneficiary.contactNumber = "0917";
  let saved;
  let replay;
  const staffAlerts = [];
  const audits = [];
  stub(prisma.schedule, "findUnique", async () => record);
  stub(prisma.distribution, "findUnique", async ({ where }) => {
    assert.deepEqual(where, { distributionId });
    return { program: { officeId: null } };
  });
  stub(prisma.idempotencyRecord, "findUnique", async () => replay);
  stub(prisma.idempotencyRecord, "create", async ({ data }) => { replay = data; });
  stub(prisma.notification, "findUnique", async () => saved);
  stub(prisma.notification, "findUniqueOrThrow", async () => saved);
  stub(prisma.notification, "createMany", async ({ data: [row] }) => {
    assert.equal(saved, undefined);
    saved = { ...row, notificationId, beneficiary: record.beneficiary, distribution: record.distribution, createdAt: new Date() };
    return { count: 1 };
  });
  stub(prisma.user, "findMany", async () => [{ userId, role: "SYSTEM_ADMIN" }]);
  stub(prisma.staffNotification, "upsert", async ({ create }) => {
    staffAlerts.push(create);
    return { ...create, notificationId, createdAt: new Date() };
  });
  stub(prisma.auditLog, "create", async ({ data }) => { audits.push(data); });
  stub(prisma, "$transaction", async (callback) => callback(prisma));

  const req = {
    auth: { userId }, staffUser: { role: "SYSTEM_ADMIN" }, validatedParams: { scheduleId },
    validatedBody: { notificationType: "SCHEDULE_CREATED" }, headers: {}, get: () => notificationId,
  };
  const invoke = () => new Promise((resolve, reject) => enqueueScheduleNotification(req, {
    status() { return this; }, json: resolve, set() {},
  }, reject));
  const first = await invoke();
  assert.equal(first.data.queuedCount, 0);
  assert.equal(first.data.invalidContactCount, 1);
  assert.equal(first.data.notifications[0].status, "FAILED");
  assert.equal(first.data.notifications[0].lastErrorCode, "INVALID_RECIPIENT");
  assert.throws(() => assertNotificationRetryable(saved), { code: "NOTIFICATION_CONTACT_REQUIRED" });
  assert.equal(staffAlerts.length, 1);
  assert.match(staffAlerts[0].message, /update the beneficiary's registered mobile number/);
  assert.equal(audits[0].details.invalidContactCount, 1);
  assert.deepEqual(await invoke(), JSON.parse(JSON.stringify(first)));
  assert.equal(staffAlerts.length, 1);
});

test("idempotency keys replay matching requests and reject payload conflicts", () => {
  const key = requireIdempotencyKey({ get: () => notificationId }, "notification enqueueing");
  assert.equal(key, notificationId);
  assert.throws(
    () => requireIdempotencyKey({ get: () => null }, "notification enqueueing"),
    { code: "IDEMPOTENCY_KEY_REQUIRED" },
  );
  const firstHash = idempotencyRequestHash({ notificationType: "SCHEDULE_CREATED", scheduleIds: [scheduleId] });
  const sameHash = idempotencyRequestHash({ scheduleIds: [scheduleId], notificationType: "SCHEDULE_CREATED" });
  const changedHash = idempotencyRequestHash({ notificationType: "SCHEDULE_UPDATED", scheduleIds: [scheduleId] });
  assert.equal(firstHash, sameHash);
  assert.doesNotThrow(() => assertIdempotencyRequestMatches({ requestHash: firstHash }, sameHash));
  assert.throws(
    () => assertIdempotencyRequestMatches({ requestHash: firstHash }, changedHash),
    { code: "IDEMPOTENCY_KEY_REUSED" },
  );
});

test("notification RBAC permits global staff and strictly scopes facilitators", () => {
  const facilitator = { role: "BARANGAY_FACILITATOR", barangayId: barangayA };
  assert.equal(resolveNotificationBarangay({ role: "SYSTEM_ADMIN" }), undefined);
  assert.equal(resolveNotificationBarangay({ role: "DSWD_STAFF" }), undefined);
  assert.equal(resolveNotificationBarangay(facilitator), barangayA);
  assert.doesNotThrow(() => assertNotificationBarangayAccess(facilitator, barangayA));
  assert.throws(() => assertNotificationBarangayAccess(facilitator, barangayB), { code: "FORBIDDEN" });
  assert.throws(
    () => resolveNotificationBarangay({ role: "BARANGAY_FACILITATOR", barangayId: null }),
    { code: "BARANGAY_ASSIGNMENT_REQUIRED" },
  );
  assert.throws(() => assertNotificationRetryAllowed(facilitator), { code: "FORBIDDEN" });
  assert.doesNotThrow(() => assertNotificationRetryAllowed({ role: "DSWD_STAFF" }));
  assert.doesNotThrow(() => assertNotificationTypeAllowed(facilitator, "DISTRIBUTION_REMINDER"));
  assert.throws(() => assertNotificationTypeAllowed(facilitator, "BENEFIT_CREDITED_SIMULATED"), { code: "FORBIDDEN" });
});

test("history filters are deterministic and include the facilitator Barangay relation", () => {
  assert.deepEqual(buildNotificationWhere({
    beneficiaryId,
    distributionId,
    status: "FAILED",
    channel: "SMS",
  }, barangayA), {
    beneficiaryId,
    distributionId,
    channel: "SMS",
    status: "FAILED",
    beneficiary: { is: { barangayId: barangayA } },
  });
});

test("controlled templates cover every approved type, stay short, and omit prohibited data", () => {
  for (const notificationType of NOTIFICATION_TYPES) {
    const message = renderNotificationTemplate(notificationType, {
      distributionTitle: "A".repeat(500),
      location: "B".repeat(500),
      slotStart,
      queueNumber: 12,
    });
    assert.ok(message.length <= MAX_SMS_MESSAGE_LENGTH);
    assert.doesNotMatch(message, /token|password|biometric|philsys|wallet credential/i);
  }
  assert.match(renderNotificationTemplate("BENEFIT_CREDITED_SIMULATED", {
    distributionTitle: "Test",
    location: "Hall",
    slotStart,
    queueNumber: 1,
  }), /SIMULATION.*No real funds/i);
  assert.throws(() => renderNotificationTemplate("ARBITRARY", {}), { code: "NOTIFICATION_TYPE_INVALID" });
});

test("notification rows are server-rendered, deduplicated, delayed safely, and lifecycle checked", () => {
  const now = new Date("2099-08-18T01:00:00.000Z");
  const sendAt = new Date("2099-08-19T01:00:00.000Z");
  const row = notificationRowFromSchedule(schedule(), {
    notificationType: "DISTRIBUTION_REMINDER",
    sendAt,
    initiatedById: userId,
    now,
  });
  assert.equal(row.channel, "SMS");
  assert.equal(row.providerMode, env.smsProviderMode);
  assert.equal(row.simulated, env.smsProviderMode === "SIMULATED");
  assert.equal(row.scheduledFor.toISOString(), sendAt.toISOString());
  assert.equal(row.deduplicationKey.length, 64);
  assert.equal(row.message.includes("09171234567"), false);
  assert.equal(
    notificationDeduplicationKey({ scheduleId, notificationType: row.notificationType, message: row.message }),
    notificationDeduplicationKey({ scheduleId, notificationType: row.notificationType, message: row.message }),
  );
  assert.throws(
    () => notificationScheduledFor("DISTRIBUTION_REMINDER", new Date("2099-08-21T00:00:00Z"), slotStart, now),
    { code: "NOTIFICATION_DELAY_INVALID" },
  );
  assert.throws(
    () => notificationRowFromSchedule(schedule({ status: "CANCELLED" }), {
      notificationType: "SCHEDULE_CREATED", initiatedById: userId, now,
    }),
    { code: "NOTIFICATION_LIFECYCLE_INVALID" },
  );
});

test("schedule confirmation stays stable over time and changes with wording or recipient", () => {
  assert.equal(scheduleNotificationPreviewSchema.safeParse({ notificationType: "SCHEDULE_CREATED" }).success, true);
  assert.equal(scheduleNotificationEnqueueSchema.safeParse({ notificationType: "SCHEDULE_CREATED", previewHash: "x" }).success, false);
  const first = notificationRowFromSchedule(schedule(), {
    notificationType: "SCHEDULE_CREATED", initiatedById: userId, now: new Date("2099-08-18T01:00:00Z"),
  });
  const later = notificationRowFromSchedule(schedule(), {
    notificationType: "SCHEDULE_CREATED", initiatedById: userId, now: new Date("2099-08-18T01:01:00Z"),
  });
  const hash = scheduleNotificationPreviewHash(first, "09171234567");
  assert.equal(hash, scheduleNotificationPreviewHash(later, "+639171234567"));
  assert.notEqual(hash, scheduleNotificationPreviewHash(later, "09171234568"));
  assert.notEqual(hash, scheduleNotificationPreviewHash({ ...later, message: "Different schedule" }, "09171234567"));
});

test("notification persistence reuses one row for the same deduplication key", async () => {
  let stored = null;
  const database = {
    notification: {
      findUnique: async () => stored,
      findUniqueOrThrow: async () => stored,
      createMany: async ({ data: [data], skipDuplicates }) => {
        assert.equal(skipDuplicates, true);
        stored = {
          notificationId,
          ...data,
          providerReference: null,
          attemptCount: 0,
          lastErrorCode: null,
          sentAt: null,
          failedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          beneficiary: { contactNumber: "09171234567", barangayId: barangayA },
          schedule: null,
          distribution: null,
        };
        return { count: 1 };
      },
    },
  };
  const row = notificationRowFromSchedule(schedule(), {
    notificationType: "SCHEDULE_CREATED",
    initiatedById: userId,
    now: new Date("2099-08-18T01:00:00Z"),
  });
  const first = await createNotificationRows([row], database);
  const second = await createNotificationRows([row], database);
  assert.equal(first.notifications[0].notificationId, second.notifications[0].notificationId);
  assert.equal(first.newlyCreated.length, 1);
  assert.equal(second.newlyCreated.length, 0);
});

test("public notification fields mask recipients and exclude private delivery locks", () => {
  assert.equal(maskRecipient("+63 917 123 4567"), "********4567");
  assert.equal(maskRecipient(null), null);
  assert.equal(notificationPublicSelect.beneficiary.select.contactNumber, true);
  for (const field of ["passwordHash", "philsysNumber", "faceEmbedding", "tokenHash"]) {
    assert.equal(Object.hasOwn(notificationPublicSelect, field), false);
  }
  const response = notificationToResponse({
    notificationId,
    beneficiaryId,
    scheduleId,
    distributionId,
    channel: "SMS",
    message: "Controlled message",
    notificationType: "SCHEDULE_CREATED",
    status: "PENDING",
    providerMode: "SIMULATED",
    providerReference: null,
    simulated: true,
    attemptCount: 0,
    lastErrorCode: null,
    scheduledFor: new Date("2099-08-19T01:00:00Z"),
    sentAt: null,
    failedAt: null,
    createdAt: new Date("2099-08-18T01:00:00Z"),
    updatedAt: new Date("2099-08-18T01:00:00Z"),
    processingToken: "88888888-8888-4888-8888-888888888888",
    recipientMasked: "*******4567",
    deliveryContextHash: "private-context-hash",
    beneficiary: { contactNumber: "09171234567", barangayId: barangayA },
    schedule: null,
    distribution: null,
  });
  assert.equal(response.recipientMasked, "*******4567");
  assert.equal(Object.hasOwn(response, "beneficiary"), false);
  assert.equal(Object.hasOwn(response, "processingToken"), false);
  assert.equal(Object.hasOwn(response, "deliveryContextHash"), false);
  assert.match(response.simulationDisclosure, /no real SMS/i);
  assert.match(response.createdAt, /\+08:00$/);
});

test("simulated SMS provider is deterministic, handles missing contacts, and never calls fetch", async () => {
  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error("Network access forbidden");
  };
  try {
    const provider = createSimulatedSmsProvider({ failureMode: "NONE" });
    const success = await provider.send({
      notificationId,
      recipient: "09171234567",
      message: "Controlled",
    });
    assert.equal(success.success, true);
    assert.equal(success.simulated, true);
    assert.equal(success.providerReference, simulatedProviderReference(notificationId));
    assert.equal(normalizePhilippineMobileNumber("0917 123 4567"), "+639171234567");
    assert.equal((await provider.send({ notificationId, recipient: null, message: "Controlled" })).errorCode, "MISSING_RECIPIENT");
    assert.equal((await provider.send({ notificationId, recipient: "123", message: "Controlled" })).errorCode, "INVALID_RECIPIENT");
    const failed = await createSimulatedSmsProvider({ failureMode: "ALWAYS_FAIL" }).send({
      notificationId,
      recipient: "09171234567",
      message: "Controlled",
    });
    assert.deepEqual({ success: failed.success, retryable: failed.retryable, errorCode: failed.errorCode }, {
      success: false,
      retryable: true,
      errorCode: "SIMULATED_PROVIDER_FAILURE",
    });
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("queue jobs use stable IDs, bounded exponential retries, delays, and ID-only payloads", async () => {
  const now = new Date("2099-08-18T01:00:00.000Z");
  const notification = { notificationId, scheduledFor: new Date(now.getTime() + 60_000) };
  const options = notificationJobOptions(notification, now);
  assert.equal(notificationJobId(notificationId), `notification-${notificationId}`);
  assert.ok(options.attempts >= 1 && options.attempts <= 5);
  assert.deepEqual(options.backoff, { type: "exponential", delay: options.backoff.delay });
  assert.equal(options.delay, 60_000);
  let jobs;
  const queue = { addBulk: async (value) => { jobs = value; return value; } };
  await enqueueNotificationJobs([notification], { queue, now });
  assert.deepEqual(jobs[0].data, { notificationId });
  assert.equal(JSON.stringify(jobs[0]).includes("09171234567"), false);
  assert.equal(JSON.stringify(jobs[0]).includes("message"), false);
});

test("queue health is safe and reports a controlled unavailable state", async () => {
  const ready = await notificationQueueHealth({
    queue: {
      waitUntilReady: async () => "PONG",
      getJobCounts: async () => ({ waiting: 1, active: 0, delayed: 2, failed: 0 }),
      getWorkers: async () => [],
    },
  });
  assert.equal(ready.status, "ready");
  assert.equal(ready.workerCount, 0);
  assert.equal(Object.hasOwn(ready, "redisUrl"), false);
  const unavailable = await notificationQueueHealth({
    queue: { waitUntilReady: async () => { throw new Error("offline"); } },
  });
  assert.deepEqual({ status: unavailable.status, simulatedSmsOnly: unavailable.simulatedSmsOnly }, {
    status: "unavailable", simulatedSmsOnly: env.smsProviderMode === "SIMULATED",
  });
  assert.equal(JSON.stringify(unavailable).includes("offline"), false);
});

function workerDatabase({ providerRecipient = "09171234567" } = {}) {
  const appointment = schedule();
  appointment.beneficiary.contactNumber = providerRecipient;
  const state = {
    notification: {
      notificationId,
      beneficiaryId,
      scheduleId,
      distributionId,
      initiatedById: userId,
      channel: "SMS",
      message: "Controlled schedule notification",
      notificationType: "SCHEDULE_CREATED",
      status: "PENDING",
      simulated: true,
      deliveryContextHash: notificationDeliveryContextHash(appointment, "SCHEDULE_CREATED"),
      recipientMasked: maskRecipient(providerRecipient),
      processingToken: null,
      processingStartedAt: null,
      attemptCount: 0,
      beneficiary: { contactNumber: providerRecipient, barangayId: barangayA },
    },
    scheduleNotificationAt: null,
    schedule: appointment,
    audits: [],
  };
  const notification = {
    updateMany: async ({ where, data }) => {
      const row = state.notification;
      if (where.notificationId !== row.notificationId || (where.status && where.status !== row.status)) return { count: 0 };
      if (Object.hasOwn(where, "processingToken") && where.processingToken !== row.processingToken) return { count: 0 };
      if (where.OR && row.processingToken && row.processingStartedAt) return { count: 0 };
      for (const [key, value] of Object.entries(data)) {
        if (value && typeof value === "object" && Object.hasOwn(value, "increment")) row[key] += value.increment;
        else row[key] = value;
      }
      return { count: 1 };
    },
    findUnique: async () => ({ ...state.notification, beneficiary: { ...state.notification.beneficiary } }),
  };
  const database = {
    notification,
    schedule: { findUnique: async () => state.schedule, updateMany: async ({ data }) => { state.scheduleNotificationAt = data.notificationAt; return { count: 1 }; } },
    auditLog: { create: async ({ data }) => { state.audits.push(data); return data; } },
    $transaction: async (callback) => callback(database),
  };
  return { database, state };
}

test("worker stops a changed recipient, cancelled/rescheduled event, completed claim or legacy notice before the provider", async () => {
  for (const change of [
    state => { state.schedule.beneficiary.contactNumber = "09991234567"; },
    state => { state.schedule.status = "CANCELLED"; },
    state => { state.schedule.slot.slotStart = new Date("2099-08-20T02:00:00Z"); },
    state => { state.schedule.distribution.status = "CLOSED"; },
    state => { state.schedule.beneficiary.status = "INACTIVE"; },
    state => { state.schedule.claim = { claimStatus: "CLAIMED" }; },
    state => { state.schedule.slot.slotEnd = new Date("2000-01-01T00:00:00Z"); },
    state => { state.notification.deliveryContextHash = null; },
    state => { state.schedule = null; },
  ]) {
    const { database, state } = workerDatabase();
    state.notification.notificationType = "DISTRIBUTION_REMINDER";
    state.notification.deliveryContextHash = notificationDeliveryContextHash(state.schedule, "DISTRIBUTION_REMINDER");
    change(state);
    let calls = 0;
    const result = await processNotificationJob({ data: { notificationId }, attemptsMade: 0, opts: { attempts: 3 } }, {
      database, publishLifecycle: ignoreNotificationLifecycle,
      provider: { send: async () => { calls++; assert.fail("A stale notice must not reach the provider"); } },
    });
    assert.equal(calls, 0);
    assert.equal(result.outcome, "FAILED");
    assert.ok(["NOTIFICATION_REVIEW_REQUIRED", "NOTIFICATION_CONTEXT_CHANGED"].includes(result.errorCode));
    assert.equal(state.notification.status, "FAILED");
    assert.equal(state.notification.deduplicationKey, null);
    assert.throws(() => assertNotificationRetryable(state.notification), { code: "NOTIFICATION_REVIEW_REQUIRED" });
    assert.equal(state.scheduleNotificationAt, null);
  }
});

test("opening a draft event is allowed; cancellation notices and unchanged delayed reminders still send", async () => {
  for (const type of ["DISTRIBUTION_REMINDER", "SCHEDULE_CANCELLED"]) {
    const { database, state } = workerDatabase();
    state.schedule.distribution.status = "DRAFT";
    if (type === "SCHEDULE_CANCELLED") state.schedule.status = "CANCELLED";
    state.notification.notificationType = type;
    state.notification.deliveryContextHash = notificationDeliveryContextHash(state.schedule, type);
    state.schedule.distribution.status = "OPEN";
    const result = await processNotificationJob({ data: { notificationId }, attemptsMade: 0, opts: { attempts: 1 } }, {
      database, provider: createSimulatedSmsProvider({ failureMode: "NONE" }), publishLifecycle: ignoreNotificationLifecycle,
    });
    assert.equal(result.outcome, "SENT_SIMULATED");
  }
});

test("recipient history is immutable and a fresh preview creates a new destination/context key", () => {
  const current = schedule();
  const before = notificationRowFromSchedule(current, { notificationType: "SCHEDULE_CREATED", initiatedById: userId });
  current.beneficiary.contactNumber = "09991239876";
  const after = notificationRowFromSchedule(current, { notificationType: "SCHEDULE_CREATED", initiatedById: userId });
  assert.notEqual(before.deliveryContextHash, after.deliveryContextHash);
  assert.notEqual(before.deduplicationKey, after.deduplicationKey);
  const history = notificationToResponse({ ...before, beneficiary: current.beneficiary });
  assert.equal(history.recipientMasked, "*******4567");
  assert.equal(Object.hasOwn(history, "deliveryContextHash"), false);
  assert.equal(notificationToResponse({ beneficiary: current.beneficiary }).recipientMasked, null, "Legacy history must not guess an original destination.");
});

test("worker atomically transitions PENDING to SENT and updates schedule notificationAt", async () => {
  const { database, state } = workerDatabase();
  let providerCalls = 0;
  const provider = { send: async () => { providerCalls += 1; return {
    success: true, simulated: true, providerReference: "sim_ref", retryable: false,
  }; } };
  const now = new Date("2099-08-18T01:00:00Z");
  const lifecycleEvents = [];
  const result = await processNotificationJob({ data: { notificationId }, attemptsMade: 0, opts: { attempts: 3 } }, {
    database,
    provider,
    now,
    publishLifecycle: async (...event) => { lifecycleEvents.push(event); return true; },
  });
  assert.equal(result.outcome, "SENT_SIMULATED");
  assert.equal(state.notification.status, "SENT");
  assert.equal(state.notification.sentAt, now);
  assert.equal(state.notification.failedAt, null);
  assert.equal(state.notification.attemptCount, 1);
  assert.equal(state.scheduleNotificationAt, now);
  assert.equal(providerCalls, 1);
  assert.equal(state.audits[0].action, "SIMULATED_NOTIFICATION_MARKED_SENT");
  assert.equal(JSON.stringify(state.audits).includes("Controlled schedule notification"), false);
  assert.equal(JSON.stringify(state.audits).includes("09171234567"), false);
  assert.equal(lifecycleEvents[0][0], "notification.sent");
  assert.equal(lifecycleEvents[0][1].notificationId, notificationId);
});

test("automatic SMS dispatch confirms completed cash and goods handovers using the saved receipt", async () => {
  const now = new Date("2099-08-21T01:00:00Z");
  for (const [releaseMethod, amount] of [["PHYSICAL_CASH", "₱1000.00"], ["PHYSICAL_GOODS", "1 food pack"]]) {
    const { database, state } = workerDatabase();
    state.schedule.claim = { claimStatus: "VERIFIED" };
    state.schedule.status = "CHECKED_IN";
    database.schedule.findUniqueOrThrow = database.schedule.findUnique;
    database.notification.createMany = async ({ data, skipDuplicates }) => {
      assert.equal(skipDuplicates, true);
      Object.assign(state.notification, data[0]);
    };
    database.notification.findMany = async ({ where }) => {
      assert.deepEqual(where.notificationType.in, ["DISTRIBUTION_OPENED", "PHYSICAL_RELEASE_COMPLETED"]);
      return where.notificationType.in.includes(state.notification.notificationType) ? [{ notificationId }] : [];
    };
    const details = { scheduleId, initiatedById: userId, now, amount, receiptNo: "GA-123" };
    await assert.rejects(recordPhysicalReleaseSms(database, details), { code: "NOTIFICATION_LIFECYCLE_INVALID" });
    state.schedule.claim = { claimStatus: "CLAIMED", releaseMethod, releasedAt: now };
    await recordPhysicalReleaseSms(database, details);
    const [job] = await pendingAutomaticSmsNotices(database, now);
    state.schedule.distribution.status = "CLOSED";
    let calls = 0;
    const result = await processNotificationJob({ data: job, attemptsMade: 0 }, {
      database, now, publishLifecycle: ignoreNotificationLifecycle,
      provider: { send: async ({ recipient, message }) => {
        calls++;
        assert.equal(recipient, "09171234567");
        assert.equal(message, `GarantiyAid: You received ${amount}. Receipt GA-123.`);
        return { success: true, simulated: true, providerReference: "sim-release" };
      } },
    });
    assert.equal(result.outcome, "SENT_SIMULATED");
    assert.equal(calls, 1);
    assert.equal(state.scheduleNotificationAt, null);
  }
});

test("worker keeps one row during retry, uses exponential BullMQ attempts, then marks permanent failure", async () => {
  const provider = createSimulatedSmsProvider({ failureMode: "ALWAYS_FAIL" });
  const first = workerDatabase();
  await assert.rejects(
    () => processNotificationJob({ data: { notificationId }, attemptsMade: 0, opts: { attempts: 3 } }, {
      database: first.database, provider, publishLifecycle: ignoreNotificationLifecycle,
    }),
    RetryableSimulatedSmsError,
  );
  assert.equal(first.state.notification.status, "PENDING");
  assert.equal(first.state.notification.attemptCount, 1);
  assert.equal(first.state.audits.length, 0);
  assert.equal(first.state.notification.notificationId, notificationId);

  const final = workerDatabase();
  const result = await processNotificationJob({ data: { notificationId }, attemptsMade: 2, opts: { attempts: 3 } }, {
    database: final.database, provider, publishLifecycle: ignoreNotificationLifecycle,
  });
  assert.equal(result.outcome, "FAILED");
  assert.equal(final.state.notification.status, "FAILED");
  assert.ok(final.state.notification.failedAt instanceof Date);
  assert.equal(final.state.notification.sentAt, null);
  assert.equal(final.state.audits[0].action, "SIMULATED_NOTIFICATION_PERMANENTLY_FAILED");
});

test("missing recipients fail permanently without retries and never update Schedule.notificationAt", async () => {
  const { database, state } = workerDatabase({ providerRecipient: null });
  const result = await processNotificationJob({
    data: { notificationId }, attemptsMade: 0, opts: { attempts: 3 },
  }, {
    database,
    provider: createSimulatedSmsProvider({ failureMode: "NONE" }),
    publishLifecycle: ignoreNotificationLifecycle,
  });
  assert.equal(result.outcome, "FAILED");
  assert.equal(result.errorCode, "MISSING_RECIPIENT");
  assert.equal(state.notification.status, "FAILED");
  assert.equal(state.notification.attemptCount, 1);
  assert.equal(state.scheduleNotificationAt, null);
});

test("manual retry lifecycle accepts FAILED only", () => {
  assert.doesNotThrow(() => assertNotificationRetryable({ status: "FAILED" }));
  for (const status of ["PENDING", "SENT", "READ"]) {
    assert.throws(() => assertNotificationRetryable({ status }), { code: "NOTIFICATION_NOT_RETRYABLE" });
  }
});

test("unexpected BullMQ exhaustion is reflected as a permanent database failure", async () => {
  const { database, state } = workerDatabase();
  state.notification.processingToken = "88888888-8888-4888-8888-888888888888";
  const updated = await markExhaustedNotificationJob(notificationId, {
    database,
    publishLifecycle: ignoreNotificationLifecycle,
  });
  assert.equal(updated, true);
  assert.equal(state.notification.status, "FAILED");
  assert.equal(state.notification.lastErrorCode, "QUEUE_JOB_ATTEMPTS_EXHAUSTED");
  assert.equal(state.audits[0].action, "SIMULATED_NOTIFICATION_PERMANENTLY_FAILED");
});

test("worker concurrency guard allows only one simulated provider call", async () => {
  const { database, state } = workerDatabase();
  let providerCalls = 0;
  const provider = { send: async () => {
    providerCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return { success: true, simulated: true, providerReference: "sim_once", retryable: false };
  } };
  const job = { data: { notificationId }, attemptsMade: 0, opts: { attempts: 3 } };
  const results = await Promise.all([
    processNotificationJob(job, { database, provider, publishLifecycle: ignoreNotificationLifecycle }),
    processNotificationJob(job, { database, provider, publishLifecycle: ignoreNotificationLifecycle }),
  ]);
  assert.equal(providerCalls, 1);
  assert.deepEqual(results.map((value) => value.outcome).sort(), ["SENT_SIMULATED", "SKIPPED"]);
  assert.equal(state.notification.status, "SENT");
});

test("SimGate worker preserves old simulation records and prevents uncertain/crashed sends from repeating", async () => {
  const previousMode = env.smsProviderMode;
  env.smsProviderMode = "SIMGATE";
  try {
    const job = { data: { notificationId }, attemptsMade: 0, opts: { attempts: 3 } };
    let calls = 0;
    const provider = { send: async () => { calls++; return { success: true, simulated: false, providerReference: "simgate-test-id" }; } };
    const accepted = workerDatabase();
    Object.assign(accepted.state.notification, { providerMode: "SIMGATE", simulated: false });
    const result = await processNotificationJob(job, { database: accepted.database, provider, publishLifecycle: ignoreNotificationLifecycle });
    assert.equal(result.outcome, "SMS_GATEWAY_ACCEPTED");
    assert.equal(result.realSmsSent, false);
    assert.equal(accepted.state.audits[0].action, "SMS_GATEWAY_ACCEPTED");
    await processNotificationJob(job, { database: accepted.database, provider, publishLifecycle: ignoreNotificationLifecycle });
    assert.equal(calls, 1);

    const uncertain = workerDatabase();
    Object.assign(uncertain.state.notification, { providerMode: "SIMGATE", simulated: false, lastErrorCode: "SIMGATE_SEND_STARTED" });
    const stopped = await processNotificationJob(job, { database: uncertain.database, provider, publishLifecycle: ignoreNotificationLifecycle });
    assert.equal(stopped.errorCode, "SIMGATE_DELIVERY_UNCONFIRMED");
    assert.equal(calls, 1);
    assert.throws(() => assertNotificationRetryable(uncertain.state.notification), { code: "SMS_DELIVERY_UNCONFIRMED" });

    const crashed = workerDatabase();
    Object.assign(crashed.state.notification, { providerMode: "SIMGATE", simulated: false,
      lastErrorCode: "SIMGATE_SEND_STARTED", processingToken: "old-worker", processingStartedAt: new Date() });
    await processNotificationJob(job, { database: crashed.database, provider, publishLifecycle: ignoreNotificationLifecycle });
    assert.equal(crashed.state.notification.status, "FAILED");
    assert.equal(crashed.state.notification.lastErrorCode, "SIMGATE_DELIVERY_UNCONFIRMED");
    assert.equal(calls, 1);

    const legacy = workerDatabase();
    const simulated = await processNotificationJob(job, { database: legacy.database, publishLifecycle: ignoreNotificationLifecycle });
    assert.equal(simulated.outcome, "SENT_SIMULATED");

    const disabled = workerDatabase();
    Object.assign(disabled.state.notification, { providerMode: "SIMGATE", simulated: false });
    env.smsProviderMode = "SIMULATED";
    const blocked = await processNotificationJob(job, { database: disabled.database, provider, publishLifecycle: ignoreNotificationLifecycle });
    assert.equal(blocked.errorCode, "SMS_PROVIDER_DISABLED");
    assert.equal(calls, 1);
  } finally { env.smsProviderMode = previousMode; }
});

test("changing SMS provider invalidates previews and creates a separate live notice without relabelling old rows", () => {
  const previousMode = env.smsProviderMode;
  const options = { notificationType: "SCHEDULE_CREATED", initiatedById: userId };
  try {
    env.smsProviderMode = "SIMULATED";
    const simulation = notificationRowFromSchedule(schedule(), options);
    const simulatedPreview = assistantReminderPreviewFromSchedules([schedule()], { messageTemplate: "Please bring your QR credential.", initiatedById: userId });
    env.smsProviderMode = "SIMGATE";
    const live = notificationRowFromSchedule(schedule(), options);
    assert.equal(live.simulated, false);
    assert.equal(live.providerMode, "SIMGATE");
    assert.notEqual(live.deduplicationKey, simulation.deduplicationKey);
    assert.notEqual(scheduleNotificationPreviewHash(live, "09171234567"), scheduleNotificationPreviewHash(simulation, "09171234567"));
    assert.notEqual(assistantReminderPreviewFromSchedules([schedule()], { messageTemplate: "Please bring your QR credential.", initiatedById: userId }).previewHash, simulatedPreview.previewHash);
    const response = notificationToResponse({ ...live, createdAt: new Date() });
    assert.equal(response.simulationDisclosure, null);
    assert.match(response.deliveryDisclosure, /not confirmation/);
  } finally { env.smsProviderMode = previousMode; }
});

test("a simulated provider result cannot mark a live SMS request as gateway accepted", async () => {
  const previousMode = env.smsProviderMode;
  env.smsProviderMode = "SIMGATE";
  try {
    const { database, state } = workerDatabase();
    Object.assign(state.notification, { providerMode: "SIMGATE", simulated: false });
    const provider = createSimulatedSmsProvider({ failureMode: "NONE" });
    const result = await processNotificationJob({ data: { notificationId }, attemptsMade: 0, opts: { attempts: 3 } }, {
      database, provider, publishLifecycle: ignoreNotificationLifecycle,
    });
    assert.equal(result.outcome, "FAILED");
    assert.equal(result.errorCode, "SMS_PROVIDER_RESULT_MISMATCH");
    assert.equal(state.notification.status, "FAILED");
    assert.equal(state.notification.sentAt, null);
    assert.equal(state.notification.providerReference, null);
    assert.equal(state.scheduleNotificationAt, null);
    assert.equal(state.audits[0].action, "SMS_NOTIFICATION_FAILED");
    assert.equal(state.audits.some((row) => row.action === "SMS_GATEWAY_ACCEPTED"), false);
  } finally { env.smsProviderMode = previousMode; }
});

test("notification audit and realtime sanitizers remove messages and recipient data", () => {
  const payload = {
    notificationId,
    message: "Full controlled message",
    recipient: "09171234567",
    contactNumber: "09171234567",
    password: "hidden",
    status: "SENT",
  };
  assert.deepEqual(sanitizeRealtimePayload(payload), { notificationId, status: "SENT" });
  const audit = sanitizeAuditDetails(payload);
  assert.equal(audit.message, "[REDACTED]");
  assert.equal(audit.recipient, "[REDACTED]");
  assert.equal(audit.contactNumber, "[REDACTED]");
});

test("worker notification relay carries only the allowed realtime lifecycle fields", () => {
  const relay = notificationRelayEnvelope("notification.sent", {
    notificationId,
    beneficiaryId,
    scheduleId,
    distributionId,
    channel: "SMS",
    notificationType: "SCHEDULE_UPDATED",
    message: "Do not relay this message",
    beneficiary: { barangayId: barangayA, contactNumber: "09171234567" },
  }, {
    status: "SENT",
    simulated: true,
    realSmsSent: false,
    recipient: "09171234567",
  });
  assert.deepEqual(relay, {
    eventName: "notification.sent",
    distributionId,
    barangayId: barangayA,
    data: {
      notificationId,
      beneficiaryId,
      scheduleId,
      notificationType: "SCHEDULE_UPDATED",
      channel: "SMS",
      status: "SENT",
      simulated: true,
      realSmsSent: false,
    },
  });
  assert.equal(JSON.stringify(relay).includes("09171234567"), false);
  assert.equal(JSON.stringify(relay).includes("Do not relay"), false);
});

test("API relay delivers worker completion and notification metrics events", async () => {
  const published = [];
  const delivered = await deliverNotificationRelayMessage(JSON.stringify({
    eventName: "notification.sent",
    distributionId,
    barangayId: barangayA,
    data: {
      notificationId,
      beneficiaryId,
      scheduleId,
      notificationType: "SCHEDULE_UPDATED",
      channel: "SMS",
      status: "SENT",
      simulated: true,
      realSmsSent: false,
      message: "untrusted extra field",
    },
  }), async (eventName, payload) => { published.push({ eventName, payload }); return true; });
  assert.equal(delivered, true);
  assert.deepEqual(published.map(({ eventName }) => eventName), [
    "notification.sent",
    "notification.metrics.updated",
  ]);
  assert.equal(published[0].payload.data.message, undefined);
  assert.equal(published[1].payload.data.reason, "NOTIFICATION_SENT");
});

test("API relay rejects unsupported worker events", async () => {
  let publishCalls = 0;
  const delivered = await deliverNotificationRelayMessage(JSON.stringify({
    eventName: "wallet.transaction.completed",
    data: { notificationId },
  }), async () => { publishCalls += 1; });
  assert.equal(delivered, false);
  assert.equal(publishCalls, 0);
});

test("API replicas disconnect only valid relayed mobile session IDs", async () => {
  const sessionIds = ["82dcf1e3-7717-4fe0-be1c-57a5589873d1", "b48ed9c7-168f-41df-a0ab-32c2cf30c6c5"];
  const disconnected = [];
  const relay = ids => deliverNotificationRelayMessage(JSON.stringify({ eventName: "mobile.sessions.revoked", sessionIds: ids }),
    () => assert.fail("Mobile session revocations must not publish staff notifications."), id => disconnected.push(id));
  assert.equal(await relay([...sessionIds, "invalid-room"]), false);
  assert.deepEqual(disconnected, []);
  assert.equal(await relay(sessionIds), true);
  assert.deepEqual(disconnected, sessionIds);
});

test("Redis retry diagnostics expose the cause, throttle duplicates, and report recovery", () => {
  let timestamp = 1_000;
  const warnings = [];
  const recoveries = [];
  const reporter = createRedisErrorReporter({
    errorEvent: "TEST_REDIS_ERROR",
    recoveryEvent: "TEST_REDIS_RECOVERED",
    logIntervalMs: 5_000,
    now: () => timestamp,
    warn: (entry) => warnings.push(entry),
    info: (entry) => recoveries.push(entry),
  });
  const error = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:6379"), {
    code: "ECONNREFUSED",
    errno: -4_078,
    syscall: "connect",
    address: "127.0.0.1",
    port: 6_379,
  });

  assert.deepEqual(redisConnectionErrorDetails(error), {
    errorName: "Error",
    errorCode: "ECONNREFUSED",
    errorMessage: "connect ECONNREFUSED 127.0.0.1:6379",
    errorNumber: -4_078,
    syscall: "connect",
    address: "127.0.0.1",
    port: 6_379,
  });
  assert.equal(reporter.report(error), true);
  timestamp = 2_000;
  assert.equal(reporter.report(error), false);
  timestamp = 6_000;
  assert.equal(reporter.report(error), true);
  assert.equal(warnings.length, 2);
  assert.equal(warnings[0].errorCode, "ECONNREFUSED");
  assert.equal(warnings[0].retrying, true);
  assert.equal(warnings[1].suppressedErrors, 1);

  timestamp = 7_000;
  assert.equal(reporter.report(error), false);
  timestamp = 8_000;
  assert.equal(reporter.recovered({ channel: "test:realtime" }), true);
  assert.deepEqual(recoveries, [{
    channel: "test:realtime",
    event: "TEST_REDIS_RECOVERED",
    downtimeMs: 7_000,
    suppressedErrors: 1,
  }]);
  assert.equal(reporter.recovered(), false);
});

test("local Redis avoids the Docker TCP keep-alive reset while remote Redis retains probes", () => {
  const connection = createRedisConnection("garantiyaid-keepalive-test");
  assert.equal(redisTcpKeepAliveDelay("redis://127.0.0.1:6379"), null);
  assert.equal(redisTcpKeepAliveDelay("redis://localhost:6379"), null);
  assert.equal(redisTcpKeepAliveDelay("rediss://cache.internal:6380"), 30_000);
  assert.equal(connection.options.keepAlive, null);
  connection.disconnect(false);
});

test("Phase 9 Socket.IO event vocabulary is server-controlled and complete", () => {
  for (const eventName of [
    "notification.queued",
    "notification.sent",
    "notification.failed",
    "notification.metrics.updated",
  ]) {
    assert.ok(REALTIME_EVENT_NAMES.includes(eventName));
  }
});

function routeSurface(router) {
  return router.stack
    .filter((layer) => layer.route)
    .flatMap((layer) => Object.keys(layer.route.methods).map((method) => `${method.toUpperCase()} ${layer.route.path}`));
}

test("notification route surface exposes history, summary, controlled assistant reminders, enqueue, and retry", () => {
  assert.deepEqual(routeSurface(notificationRoutes).sort(), [
    "GET /",
    "GET /:notificationId",
    "GET /queue/health",
    "GET /summary",
    "POST /:notificationId/retry",
  ].sort());
  assert.deepEqual(routeSurface(distributionNotificationRoutes).sort(), [
    "GET /:distributionId/notifications",
    "POST /:distributionId/notifications/assistant-enqueue",
    "POST /:distributionId/notifications/assistant-preview",
    "POST /:distributionId/notifications/enqueue",
  ].sort());
  assert.deepEqual(routeSurface(scheduleNotificationRoutes), [
    "POST /:scheduleId/notifications/preview",
    "POST /:scheduleId/notifications/enqueue",
  ]);
});

test("all notification HTTP endpoints reject unauthenticated requests", async () => {
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}/api/v1`;
  try {
    const requests = [
      fetch(`${base}/notifications`),
      fetch(`${base}/notifications/summary`),
      fetch(`${base}/notifications/queue/health`),
      fetch(`${base}/notifications/${notificationId}`),
      fetch(`${base}/distributions/${distributionId}/notifications`),
      fetch(`${base}/distributions/${distributionId}/notifications/enqueue`, {
        method: "POST", headers: { "content-type": "application/json" }, body: "{}",
      }),
      fetch(`${base}/distributions/${distributionId}/notifications/assistant-preview`, {
        method: "POST", headers: { "content-type": "application/json" }, body: "{}",
      }),
      fetch(`${base}/distributions/${distributionId}/notifications/assistant-enqueue`, {
        method: "POST", headers: { "content-type": "application/json" }, body: "{}",
      }),
      fetch(`${base}/schedules/${scheduleId}/notifications/enqueue`, {
        method: "POST", headers: { "content-type": "application/json" }, body: "{}",
      }),
      fetch(`${base}/schedules/${scheduleId}/notifications/preview`, {
        method: "POST", headers: { "content-type": "application/json" }, body: "{}",
      }),
      fetch(`${base}/notifications/${notificationId}/retry`, {
        method: "POST", headers: { "content-type": "application/json" }, body: "{}",
      }),
    ];
    const responses = await Promise.all(requests);
    assert.deepEqual(responses.map((response) => response.status), Array(11).fill(401));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
