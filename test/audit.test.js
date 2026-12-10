import test from "node:test";
import assert from "node:assert/strict";
import auditLogRoutes from "../src/modules/audit/audit.routes.js";
import {
  AUDIT_LOG_READ_ROLES,
  assertAuditLogReadAllowed,
  auditAccessWhere,
} from "../src/modules/audit/audit.policy.js";
import {
  auditLogIdSchema,
  auditLogListQuerySchema,
} from "../src/modules/audit/audit.schemas.js";
import {
  auditLogPublicSelect,
  buildAuditChanges,
  buildAuditLogWhere,
  sanitizeAuditDetails,
  sanitizeAuditLog,
  resolveAuditLogWhere,
} from "../src/modules/audit/audit.service.js";
import generated from "../src/generated/prisma/index.js";

const auditId = "11111111-1111-4111-8111-111111111111";
const recordId = "22222222-2222-4222-8222-222222222222";
const userId = "33333333-3333-4333-8333-333333333333";

test("audit diffs compare persisted values and leave personal values out of storage", () => {
  const before = {
    grantAmount: new generated.Prisma.Decimal("5000.00"),
    budgetAmount: new generated.Prisma.Decimal("25000.00"),
    applicationEndDate: new Date("2026-12-31"),
    contactNumber: "09123456789",
  };
  const after = {
    grantAmount: new generated.Prisma.Decimal("5820.00"),
    budgetAmount: new generated.Prisma.Decimal("25000"),
    applicationEndDate: new Date("2026-12-31"),
    contactNumber: "09987654321",
  };
  assert.deepEqual(buildAuditChanges(before, after, Object.keys(before), ["grantAmount", "budgetAmount", "applicationEndDate"]), [
    { field: "grantAmount", before: "5000", after: "5820" },
    { field: "contactNumber" },
  ]);
  assert.deepEqual(buildAuditChanges(after, after, Object.keys(after), ["grantAmount"]), []);
});

test("audit access follows office ownership and preserves global access for administrators", () => {
  assert.deepEqual(AUDIT_LOG_READ_ROLES, ["SYSTEM_ADMIN", "DSWD_STAFF", "PROGRAM_OFFICER", "PROGRAM_APPROVER"]);
  assert.deepEqual(auditAccessWhere({ role: "SYSTEM_ADMIN" }), {});
  assert.deepEqual(auditAccessWhere({ role: "PROGRAM_OFFICER", officeId: recordId }), { program: { officeId: recordId } });
  assert.deepEqual(auditAccessWhere({ role: "DSWD_STAFF" }), { OR: [{ programId: null }, { program: { officeId: null } }] });
  assert.doesNotThrow(() => assertAuditLogReadAllowed({ role: "SYSTEM_ADMIN" }));
  assert.doesNotThrow(() => assertAuditLogReadAllowed({ role: "DSWD_STAFF" }));
  assert.throws(
    () => assertAuditLogReadAllowed({ role: "BARANGAY_FACILITATOR" }),
    (error) => error.statusCode === 403 && error.code === "FORBIDDEN",
  );
});

test("audit log filters normalize values and validate pagination and date ranges", () => {
  const query = auditLogListQuerySchema.parse({
    page: "2",
    pageSize: "25",
    action: " beneficiary_document_rejected ",
    entityAffected: " beneficiary_document ",
    recordId,
    userId,
    dateFrom: "2026-08-01T00:00:00Z",
    dateTo: "2026-08-31T23:59:59+08:00",
  });

  assert.equal(query.page, 2);
  assert.equal(query.pageSize, 25);
  assert.equal(query.action, "BENEFICIARY_DOCUMENT_REJECTED");
  assert.equal(query.entityAffected, "BENEFICIARY_DOCUMENT");
  assert.equal(query.dateFrom.toISOString(), "2026-08-01T00:00:00.000Z");
  assert.equal(query.dateTo.toISOString(), "2026-08-31T15:59:59.000Z");
  assert.equal(auditLogIdSchema.safeParse({ auditId }).success, true);
  assert.equal(auditLogListQuerySchema.safeParse({ page: 0 }).success, false);
  assert.equal(auditLogListQuerySchema.safeParse({ pageSize: 101 }).success, false);
  assert.equal(auditLogListQuerySchema.safeParse({
    dateFrom: "2026-08-02T00:00:00Z",
    dateTo: "2026-08-01T00:00:00Z",
  }).success, false);
});

test("audit log filters build an exact, inclusive Prisma query", () => {
  const dateFrom = new Date("2026-08-01T00:00:00.000Z");
  const dateTo = new Date("2026-08-31T23:59:59.999Z");

  assert.deepEqual(buildAuditLogWhere({
    action: "BENEFICIARY_DOCUMENT_ACCEPTED",
    entityAffected: "BENEFICIARY_DOCUMENT",
    recordId,
    userId,
    dateFrom,
    dateTo,
  }), {
    action: "BENEFICIARY_DOCUMENT_ACCEPTED",
    entityAffected: "BENEFICIARY_DOCUMENT",
    recordId,
    userId,
    createdAt: { gte: dateFrom, lte: dateTo },
  });
  assert.deepEqual(buildAuditLogWhere({}), {});
});

test("the record changes view combines its action group with exact filters and access scope", async () => {
  const query = auditLogListQuerySchema.parse({ activity: "changes", action: "beneficiary_updated", entityAffected: "beneficiary" });
  const where = buildAuditLogWhere(query);
  assert.equal(where.entityAffected, "BENEFICIARY");
  assert.equal(where.action.equals, "BENEFICIARY_UPDATED");
  assert.ok(where.action.in.includes("BENEFICIARY_UPDATED"));
  assert.ok(where.action.in.includes("STAFF_ACCOUNT_UPDATED"));
  assert.ok(where.action.in.includes("ENROLLMENT_CORRECTION_REQUESTED"));
  assert.ok(!where.action.in.includes("STAFF_LOGIN"));
  assert.ok(!where.action.in.includes("AUDIT_ALLOCATION_CANCELLATIONS_FLAGGED"));
  assert.equal(auditLogListQuerySchema.safeParse({ activity: "unknown" }).success, false);
  assert.equal(sanitizeAuditLog({ action: "BENEFICIARY_UPDATED", details: null }).isRecordChange, true);
  assert.equal(sanitizeAuditLog({ action: "STAFF_LOGIN", details: null }).isRecordChange, false);
  const staff = { role: "DSWD_STAFF" };
  const scoped = await resolveAuditLogWhere(query, {}, staff);
  assert.deepEqual(scoped, { ...where, AND: [auditAccessWhere(staff)] });
});

test("audit search combines actor, beneficiary history and distribution references", async () => {
  const distributionId = "44444444-4444-4444-8444-444444444444";
  const data = {
    beneficiary: { findMany: async ({ where }) => {
      assert.equal(where.AND.length, 2);
      return [{ beneficiaryId: recordId }];
    } },
    enrollment: { findMany: async ({ where }) => {
      assert.deepEqual(where, { beneficiaryId: { in: [recordId] } });
      return [{ enrollmentId: auditId }];
    } },
    distribution: { findMany: async ({ where }) => {
      assert.equal(where.title.contains, "Food pickup");
      return [{ distributionId }];
    } },
  };
  const query = auditLogListQuerySchema.parse({
    staffSearch: " STAFF-010 ", beneficiarySearch: "Demo Recipient",
    distributionSearch: "Food pickup", action: "enrollment_approved",
  });
  const where = await resolveAuditLogWhere(query, data);
  assert.equal(where.action, "ENROLLMENT_APPROVED");
  assert.equal(where.AND[0].OR[0].user.is.OR[1].employeeId.contains, "STAFF-010");
  assert.deepEqual(where.AND[1].OR, [
    { entityAffected: "BENEFICIARY", recordId: { in: [recordId] } },
    { details: { path: ["beneficiaryId"], equals: recordId } },
    { entityAffected: "ENROLLMENT", recordId: { in: [auditId] } },
  ]);
  assert.deepEqual(where.AND[2].OR[1], { details: { path: ["distributionId"], equals: distributionId } });
  assert.deepEqual(await resolveAuditLogWhere({ distributionSearch: distributionId }, {}), { AND: [where.AND[2]] });
});

test("audit responses recursively redact credentials, tokens, secrets, and document paths", () => {
  const details = {
    safeValue: "visible",
    passwordHash: "do-not-return",
    nested: {
      totpSecret: "do-not-return",
      accessToken: "do-not-return",
      document: {
        filePath: "uploads/private.pdf",
        originalFileName: "proof.pdf",
      },
    },
    values: [
      { authorization: "Bearer do-not-return" },
      "header.payload.signature",
      "ordinary value",
    ],
  };

  assert.deepEqual(sanitizeAuditDetails(details), {
    safeValue: "visible",
    passwordHash: "[REDACTED]",
    nested: {
      totpSecret: "[REDACTED]",
      accessToken: "[REDACTED]",
      document: {
        filePath: "[REDACTED]",
        originalFileName: "proof.pdf",
      },
    },
    values: [
      { authorization: "[REDACTED]" },
      "[REDACTED]",
      "ordinary value",
    ],
  });

  const sanitized = sanitizeAuditLog({ auditId, details });
  assert.equal(sanitized.details.passwordHash, "[REDACTED]");
  assert.equal(details.passwordHash, "do-not-return");
});

test("audit user selection exposes identity only and excludes authentication/contact fields", () => {
  assert.deepEqual(auditLogPublicSelect.user.select, {
    userId: true,
    employeeId: true,
    username: true,
    fullName: true,
    role: true,
  });
  for (const sensitiveField of [
    "passwordHash",
    "totpSecret",
    "email",
    "contactNumber",
    "barangay",
  ]) {
    assert.equal(Object.hasOwn(auditLogPublicSelect.user.select, sensitiveField), false);
  }
});

test("audit entries are read-only and the review route can append a decision", () => {
  const routes = auditLogRoutes.stack
    .filter((layer) => layer.route)
    .map(({ route }) => ({ path: route.path, methods: Object.keys(route.methods) }));

  assert.deepEqual(routes, [
    { path: "/", methods: ["get"] },
    { path: "/export", methods: ["get"] },
    { path: "/:auditId", methods: ["get"] },
    { path: "/:auditId/review", methods: ["post"] },
  ]);
});
