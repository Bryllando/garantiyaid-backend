import prisma from "../../lib/prisma.js";
import { AppError } from "../../utils/AppError.js";
import { z } from "zod";
import { auditAccessWhere } from "./audit.policy.js";
import { programOwnershipWhere } from "../offices/office.policy.js";

const recordChangeActions = new Set([
  "STAFF_ACCOUNT_UPDATED", "STAFF_ACCOUNT_DEACTIVATED", "STAFF_ACCOUNT_REACTIVATED",
  "STAFF_ACCOUNT_ARCHIVED", "STAFF_ACCOUNT_RESTORED", "STAFF_ACCOUNT_DELETED",
  "BARANGAY_UPDATED", "BARANGAY_ARCHIVED", "BARANGAY_RESTORED",
  "BENEFICIARY_UPDATED", "BENEFICIARY_ARCHIVED", "BENEFICIARY_RESTORED",
  "BENEFICIARY_MERGED", "BENEFICIARY_PERMANENTLY_DELETED",
  "MOBILE_ACCOUNT_TRANSFERRED", "MOBILE_ACCOUNT_DELETED",
  "ENROLLMENT_REVIEW_STARTED", "ENROLLMENT_CORRECTION_REQUESTED", "ENROLLMENT_APPROVED",
  "ENROLLMENT_REJECTED", "ENROLLMENT_RESUBMITTED",
  "PROGRAM_UPDATED", "PROGRAM_ACTIVATED", "PROGRAM_CLOSED", "PROGRAM_ARCHIVED", "PROGRAM_RESTORED",
  "PROGRAM_APPLICATIONS_PAUSED", "PROGRAM_APPLICATIONS_RESUMED", "PROGRAM_REOPENED", "PROGRAM_CRITERION_UPDATED",
  "DISTRIBUTION_UPDATED", "DISTRIBUTION_OPENED", "DISTRIBUTION_CLOSED", "DISTRIBUTION_CANCELLED",
]);

const REDACTED_VALUE = "[REDACTED]";
const SENSITIVE_DETAIL_KEYS = new Set([
  "authorization",
  "cookie",
  "encryptionkey",
  "faceembedding",
  "filepath",
  "otp",
  "otpcode",
  "passcode",
  "password",
  "passwordhash",
  "path",
  "pin",
  "privatekey",
  "sessionid",
  "setcookie",
  "storagepath",
  "storedpath",
  "totp",
  "totpcode",
  "totpsecret",
  "recipient",
  "contactnumber",
  "message",
]);
const SENSITIVE_DETAIL_KEY_FRAGMENTS = Object.freeze([
  "password",
  "secret",
  "token",
  "filepath",
  "storedpath",
  "storagepath",
  "privatekey",
  "encryptionkey",
  "faceembedding",
  "biometrictemplate",
  "recipient",
  "contactnumber",
  "message",
]);

export const auditLogPublicSelect = {
  auditId: true,
  userId: true,
  actorType: true,
  action: true,
  entityAffected: true,
  recordId: true,
  ipAddress: true,
  details: true,
  createdAt: true,
  user: {
    select: {
      userId: true,
      employeeId: true,
      username: true,
      fullName: true,
      role: true,
    },
  },
};

function normalizedDetailKey(key) {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isSensitiveDetailKey(key) {
  const normalizedKey = normalizedDetailKey(key);
  return SENSITIVE_DETAIL_KEYS.has(normalizedKey)
    || SENSITIVE_DETAIL_KEY_FRAGMENTS.some((fragment) => normalizedKey.includes(fragment));
}

function isTokenLikeString(value) {
  return /^Bearer\s+\S+/i.test(value)
    || /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value);
}

export function sanitizeAuditDetails(value) {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeAuditDetails(item));
  }

  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, nestedValue]) => [
        key,
        isSensitiveDetailKey(key) ? REDACTED_VALUE : sanitizeAuditDetails(nestedValue),
      ]),
    );
  }

  if (typeof value === "string" && isTokenLikeString(value)) {
    return REDACTED_VALUE;
  }

  return value;
}

export function sanitizeAuditLog(auditLog) {
  return {
    ...auditLog,
    isRecordChange: recordChangeActions.has(auditLog.action),
    details: auditLog.details == null ? null : sanitizeAuditDetails(auditLog.details),
  };
}

export function buildAuditChanges(previous, current, fields, visibleFields) {
  const changes = [];
  for (const field of fields) {
    const before = JSON.stringify(previous[field] ?? null);
    const after = JSON.stringify(current[field] ?? null);
    if (before === after) continue;
    changes.push(visibleFields.includes(field)
      ? { field, before: JSON.parse(before), after: JSON.parse(after) }
      : { field });
  }
  return changes;
}

export function buildAuditLogWhere({
  activity,
  action,
  entityAffected,
  recordId,
  userId,
  dateFrom,
  dateTo,
}) {
  const actionFilter = activity === "changes"
    ? { in: [...recordChangeActions], ...(action ? { equals: action } : {}) }
    : action;
  return {
    ...(actionFilter ? { action: actionFilter } : {}),
    ...(entityAffected ? { entityAffected } : {}),
    ...(recordId ? { recordId } : {}),
    ...(userId ? { userId } : {}),
    ...(dateFrom || dateTo ? {
      createdAt: {
        ...(dateFrom ? { gte: dateFrom } : {}),
        ...(dateTo ? { lte: dateTo } : {}),
      },
    } : {}),
  };
}

function matchesAuditRecord(ids, entityAffected, detailField) {
  return {
    OR: [
      { entityAffected, recordId: { in: ids } },
      ...ids.map(id => ({ details: { path: [detailField], equals: id } })),
    ],
  };
}

const auditSearchLimit = 25;
const auditUuid = z.uuid();
const contains = (value) => ({ contains: value, mode: "insensitive" });

export async function resolveAuditLogWhere(filters, database = prisma, staffUser) {
  const { staffSearch, beneficiarySearch, distributionSearch } = filters;
  const where = buildAuditLogWhere(filters);
  const conditions = [];
  const access = auditAccessWhere(staffUser);
  const ownership = programOwnershipWhere(staffUser);
  if (Object.keys(access).length) conditions.push(access);
  if (staffSearch) {
    conditions.push({ OR: [
      { user: { is: { OR: [
        { fullName: contains(staffSearch) }, { employeeId: contains(staffSearch) }, { username: contains(staffSearch) },
      ] } } },
      { details: { path: ["deletedStaffActor", "employeeId"], string_contains: staffSearch, mode: "insensitive" } },
    ] });
  }

  if (beneficiarySearch) {
    const records = auditUuid.safeParse(beneficiarySearch).success
      ? [{ beneficiaryId: beneficiarySearch.toLowerCase() }]
      : await database.beneficiary.findMany({
        where: { ...(Object.hasOwn(ownership, "officeId") && { enrollments: { some: { program: ownership } } }), AND: beneficiarySearch.split(/\s+/).map(term => ({ OR: [
          { firstName: contains(term) }, { middleName: contains(term) }, { lastName: contains(term) },
        ] })) },
        select: { beneficiaryId: true },
        take: auditSearchLimit + 1,
      });
    if (records.length > auditSearchLimit) throw new AppError(400, "AUDIT_SEARCH_TOO_BROAD", "Enter a more specific beneficiary name or use the record ID.");
    const ids = records.map(({ beneficiaryId }) => beneficiaryId);
    const enrollments = ids.length ? await database.enrollment.findMany({
      where: { beneficiaryId: { in: ids } },
      select: { enrollmentId: true },
    }) : [];
    const condition = matchesAuditRecord(ids, "BENEFICIARY", "beneficiaryId");
    if (enrollments.length) condition.OR.push({
      entityAffected: "ENROLLMENT", recordId: { in: enrollments.map(({ enrollmentId }) => enrollmentId) },
    });
    conditions.push(condition);
  }

  if (distributionSearch) {
    const records = auditUuid.safeParse(distributionSearch).success
      ? [{ distributionId: distributionSearch.toLowerCase() }]
      : await database.distribution.findMany({
        where: { title: contains(distributionSearch), ...(Object.hasOwn(ownership, "officeId") && { program: ownership }) },
        select: { distributionId: true },
        take: auditSearchLimit + 1,
      });
    if (records.length > auditSearchLimit) throw new AppError(400, "AUDIT_SEARCH_TOO_BROAD", "Enter a more specific distribution title or use the distribution ID.");
    conditions.push(matchesAuditRecord(records.map(({ distributionId }) => distributionId), "DISTRIBUTION", "distributionId"));
  }

  return conditions.length ? { ...where, AND: conditions } : where;
}

export async function getAuditLogOrThrow(auditId, staffUser) {
  const auditLog = await prisma.auditLog.findFirst({
    where: { auditId, ...auditAccessWhere(staffUser) },
    select: auditLogPublicSelect,
  });

  if (!auditLog) {
    throw new AppError(404, "AUDIT_LOG_NOT_FOUND", "Audit log was not found.");
  }

  return sanitizeAuditLog(auditLog);
}

export async function getAuditExport(filters, database = prisma, staffUser) {
  const auditLogs = await database.auditLog.findMany({
    where: await resolveAuditLogWhere(filters, database, staffUser),
    select: auditLogPublicSelect,
    orderBy: [{ createdAt: "desc" }, { auditId: "desc" }],
  });
  return { generatedAt: new Date().toISOString(), timeZone: "Asia/Manila", auditLogs: auditLogs.map(sanitizeAuditLog), total: auditLogs.length };
}

export async function writeAuditLog({
  userId,
  actorType = "STAFF",
  action,
  entityAffected,
  recordId,
  ipAddress,
  details,
}) {
  return prisma.auditLog.create({
    data: {
      userId,
      actorType,
      action,
      entityAffected,
      recordId,
      ipAddress,
      details,
    },
  });
}
