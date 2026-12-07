import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import app from "../src/app.js";
import prisma from "../src/lib/prisma.js";
import { signAccessToken } from "../src/modules/auth/auth.service.js";

test("a draft allocation cancellation requires a reason and writes one admin-readable audit entry", async (t) => {
  const userId = "11111111-1111-4111-8111-111111111111";
  const distributionId = "22222222-2222-4222-8222-222222222222";
  const allocationId = "33333333-3333-4333-8333-333333333333";
  const beneficiaryId = "44444444-4444-4444-8444-444444444444";
  const admin = { userId, role: "SYSTEM_ADMIN", isActive: true };
  const facilitator = { ...admin, role: "BARANGAY_FACILITATOR" };
  const allocation = { allocationId, distributionId, beneficiaryId, amount: "5820", allocationStatus: "ALLOCATED", beneficiary: { firstName: "Demo", lastName: "Recipient" } };
  let status = "DRAFT";
  const entries = [];
  const db = {
    distribution: { findFirst: async () => ({ distributionId, status, programId: "program", slots: [] }) },
    program: { findUnique: async () => ({ status: "ACTIVE" }) },
    distributionAllocation: {
      findFirst: async () => ({ ...allocation }),
      updateMany: async ({ where, data }) => {
        assert.equal(where.allocationStatus, allocation.allocationStatus);
        Object.assign(allocation, data);
        return { count: 1 };
      },
    },
    schedule: { findUnique: async () => null },
    auditLog: { create: async ({ data }) => entries.push(data) },
  };
  const replace = (object, key, method) => {
    const original = object[key];
    object[key] = method;
    t.after(() => { object[key] = original; });
  };
  let actor = admin;
  replace(prisma.user, "findUnique", async () => actor);
  replace(prisma.staffSession, "findFirst", async () => ({ sessionId: "synthetic-session" }));
  replace(prisma, "$transaction", async (callback) => callback(db));
  replace(prisma.distributionAllocation, "findFirst", db.distributionAllocation.findFirst);
  replace(prisma.auditLog, "findMany", async () => entries);
  replace(prisma.auditLog, "count", async () => entries.length);

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const origin = `http://127.0.0.1:${server.address().port}/api/v1`;
  const url = `${origin}/distributions/${distributionId}/allocations/${allocationId}/cancel`;
  const headers = () => ({ Authorization: `Bearer ${signAccessToken(actor)}`, "Content-Type": "application/json" });
  const cancel = (body) => fetch(url, { method: "POST", headers: headers(), body: JSON.stringify(body) });

  assert.equal((await cancel({ reason: "   " })).status, 400);
  actor = facilitator;
  assert.equal((await cancel({ reason: "Assigned to the wrong event" })).status, 403);
  actor = admin;
  status = "OPEN";
  assert.equal((await cancel({ reason: "Assigned to the wrong event" })).status, 409);
  assert.equal(entries.length, 0);
  status = "DRAFT";
  const saved = await cancel({ reason: "  Assigned to the wrong event  " });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).data.allocation.allocationStatus, "CANCELLED");
  assert.equal((await cancel({ reason: "Assigned to the wrong event" })).status, 409);

  const response = await fetch(`${origin}/audit-logs?action=DISTRIBUTION_ALLOCATION_CANCELLED`, { headers: headers() });
  assert.equal(response.status, 200);
  const { data } = await response.json();
  assert.equal(data.pagination.total, 1);
  const [log] = data.auditLogs;
  assert.equal(log.userId, userId);
  assert.equal(log.recordId, allocationId);
  assert.equal(log.details.beneficiaryId, beneficiaryId);
  assert.equal(log.details.reason, "Assigned to the wrong event");
  assert.equal(log.details.amount, "5820.00");
  assert.deepEqual(log.details.changes, [{ field: "allocationStatus", before: "ALLOCATED", after: "CANCELLED" }]);
});
