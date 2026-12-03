import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { io as connectSocket } from "socket.io-client";

test("program edits silently refresh only approved beneficiaries on their mobile sockets", {
  skip: process.env.RUN_MOBILE_CLAIM_INTEGRATION !== "1",
}, async (t) => {
  const database = new URL(process.env.DATABASE_URL);
  assert.ok(["localhost", "127.0.0.1"].includes(database.hostname) && database.pathname === "/garantiyaid_mobile_test");

  const { default: app } = await import("../src/app.js");
  const { default: prisma } = await import("../src/lib/prisma.js");
  const { issueAccessToken } = await import("../src/modules/auth/auth.service.js");
  const { issueMobileSession } = await import("../src/modules/mobile/mobile.service.js");
  const { attachRealtimeServer, MOBILE_REALTIME_EVENT, MOBILE_REALTIME_NAMESPACE } = await import("../src/realtime/socket.js");

  const server = app.listen(0, "127.0.0.1");
  const io = attachRealtimeServer(server);
  const sockets = [];
  t.after(async () => {
    for (const socket of sockets) socket.close();
    await new Promise((resolve) => io.close(resolve));
    await prisma.$disconnect();
  });
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;

  const suffix = randomUUID().slice(0, 8);
  const { barangayId } = await prisma.barangay.create({ data: { barangayName: "Program refresh " + suffix, city: "Cebu", province: "Cebu" } });
  const admin = await prisma.user.create({ data: {
    role: "SYSTEM_ADMIN", username: "program_" + suffix, employeeId: "program-" + suffix,
    fullName: "Program test admin", email: suffix + "@example.invalid", passwordHash: "fixture-only",
  } });
  const { accessToken: staffToken } = await issueAccessToken(admin, { ipAddress: "127.0.0.1" });
  const { programId } = await prisma.program.create({ data: {
    programName: "Original program", programCode: suffix, programType: "CASH_ASSISTANCE",
    status: "DRAFT", budgetAmount: 10000, createdById: admin.userId,
    criteria: { create: { criterionName: "Adult applicant", fieldName: "AGE", operator: "GREATER_THAN_OR_EQUAL", expectedValue: 18 } },
  } });

  async function mobileClient(firstName) {
    const profile = { firstName, lastName: "Fixture", birthDate: new Date("1990-01-01"), barangayId };
    const contactNumber = "+639" + String(randomInt(1e8, 1e9));
    const { beneficiaryId } = await prisma.beneficiary.create({ data: { ...profile, contactNumber, address: "Fixture address", sex: "FEMALE" } });
    const link = await prisma.mobileBeneficiaryAccount.create({ data: {
      ...profile, beneficiaryId, issuer: "garantiyaid:phone-login", subject: randomUUID(), status: "LINKED", identityStatus: "APPROVED",
    } });
    const account = await prisma.beneficiaryMobileAccount.create({
      data: { linkId: link.accountId, registration: {}, contactNumber, verifiedAt: new Date() },
      include: { link: { include: { beneficiary: true } } },
    });
    const { accessToken } = await issueMobileSession(prisma, account, "MOBILE_PHONE_AUTHENTICATED");
    const socket = connectSocket(origin + MOBILE_REALTIME_NAMESPACE, { auth: { token: accessToken }, transports: ["websocket"], forceNew: true, reconnection: false });
    sockets.push(socket);
    const updates = [];
    socket.on(MOBILE_REALTIME_EVENT, (event) => updates.push(event.data));
    const [ready] = await once(socket, "realtime.ready", { signal: AbortSignal.timeout(5_000) });
    assert.equal(ready.linked, true);
    assert.ok(io.of(MOBILE_REALTIME_NAMESPACE).adapter.rooms.get(`beneficiary:${beneficiaryId}`)?.has(socket.id));
    return { beneficiaryId, accessToken, socket, updates };
  }

  const approved = await mobileClient("Enrolled");
  const other = await mobileClient("Unenrolled");
  await prisma.enrollment.create({ data: {
    beneficiaryId: approved.beneficiaryId, programId, status: "APPROVED", submittedFromMobile: true,
    reviewedById: admin.userId, reviewedAt: new Date(),
  } });

  async function request(path, token, method = "GET", body) {
    const response = await fetch(origin + "/api/v1" + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const payload = await response.json();
    assert.equal(response.status, 200, `${method} ${path}: ${JSON.stringify(payload.error)}`);
    return payload.data;
  }

  const programPath = `/programs/${programId}`;
  const intakePath = programPath + "/intake";
  async function expectRefresh(path, body, readCommittedChange) {
    const refresh = once(approved.socket, MOBILE_REALTIME_EVENT, { signal: AbortSignal.timeout(5_000) })
      .then(async ([event]) => {
        assert.equal(event.data.type, "PROGRAM_UPDATED");
        assert.equal(event.data.notificationId, null);
        await readCommittedChange();
      });
    await Promise.all([request(path, staffToken, "PATCH", body), refresh]);
  }

  const programName = "Renamed program";
  await expectRefresh(programPath, { programName }, async () => {
    const overview = await request("/mobile/beneficiaries/me/overview", approved.accessToken);
    assert.equal(overview.enrollments.find((item) => item.program.id === programId).program.name, programName);
  });
  await request(programPath, staffToken, "PATCH", { programName });
  await request(programPath, staffToken, "PATCH", { description: "Only the description changed." });
  await request(programPath + "/activate", staffToken, "POST");
  await expectRefresh(intakePath, { action: "PAUSE" }, async () => {
    const saved = await prisma.program.findUniqueOrThrow({ where: { programId } });
    assert.equal(saved.applicationsPaused, true);
  });
  await request(intakePath, staffToken, "PATCH", { action: "PAUSE" });

  // Flush earlier socket packets before checking for duplicates or events in the other room.
  const flush = Promise.all(sockets.map((socket) => once(socket, "test.barrier", { signal: AbortSignal.timeout(5_000) })));
  io.of(MOBILE_REALTIME_NAMESPACE).emit("test.barrier");
  await flush;
  assert.deepEqual(approved.updates.map(({ type }) => type), ["PROGRAM_UPDATED", "PROGRAM_UPDATED"]);
  assert.deepEqual(other.updates, []);
  assert.equal(await prisma.notification.count({ where: { beneficiaryId: { in: [approved.beneficiaryId, other.beneficiaryId] } } }), 0);
});
