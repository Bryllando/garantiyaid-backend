import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { io as connectSocket } from "socket.io-client";

test("office staff can process their applications and cash claims, with isolated reports and audit history", {
  skip: process.env.RUN_OFFICE_INTEGRATION !== "1",
}, async t => {
  const url = new URL(process.env.DATABASE_URL);
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname) && url.pathname === "/office_test");
  process.env.MOBILE_AUTH_MODE ??= "DEVELOPMENT";
  process.env.MOBILE_AUTH_SECRET ??= randomUUID() + randomUUID();

  const { default: app } = await import("../src/app.js");
  const { default: prisma } = await import("../src/lib/prisma.js");
  const { issueAccessToken } = await import("../src/modules/auth/auth.service.js");
  const { issueMobileSession } = await import("../src/modules/mobile/mobile.service.js");
  const { submitBeneficiaryEnrollment } = await import("../src/modules/mobile/mobileEnrollment.service.js");
  const { attachRealtimeServer, MOBILE_REALTIME_EVENT, MOBILE_REALTIME_NAMESPACE } = await import("../src/realtime/socket.js");

  const server = app.listen(0, "127.0.0.1");
  const io = attachRealtimeServer(server);
  let socket;
  t.after(async () => {
    socket?.close();
    await new Promise(resolve => io.close(resolve));
    await prisma.$disconnect();
  });
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}/api/v1`;
  const suffix = randomUUID().slice(0, 8);
  const auth = async user => (await issueAccessToken(user, { ipAddress: "127.0.0.1" })).accessToken;
  const admin = await prisma.user.create({ data: {
    role: "SYSTEM_ADMIN", username: "office_" + suffix, employeeId: "TEST-" + suffix,
    fullName: "Test administrator", email: `admin-${suffix}@example.invalid`, passwordHash: "fixture-only",
  } });
  const dswd = await prisma.user.create({ data: {
    role: "DSWD_STAFF", employeeId: "DSWD-" + suffix,
    fullName: "Test DSWD reviewer", email: `dswd-${suffix}@example.invalid`, passwordHash: "fixture-only",
  } });
  const adminToken = await auth(admin);
  const dswdToken = await auth(dswd);

  async function request(path, token, { method = "GET", body, status = 200, headers } = {}) {
    const response = await fetch(origin + path, {
      method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    const payload = await response.json();
    assert.equal(response.status, status, `${method} ${path} ${JSON.stringify(payload.error)}`);
    return payload.data;
  }

  async function office(name, code) {
    const data = await request("/offices", adminToken, {
      method: "POST", body: { officeName: name, officeCode: `${code}-${suffix}` }, status: 201,
    });
    return data.office;
  }
  const education = await office("City Education Office", "EDU");
  const housing = await office("City Housing Office", "HOUSE");
  await request(`/offices/${education.officeId}`, adminToken, {
    method: "PATCH", body: { officeName: "City Scholarship Office", officeCode: education.officeCode },
  });

  async function staff(role, officeId, label) {
    const { user, temporaryPassword } = await request("/users", adminToken, { method: "POST", status: 201, body: {
      role, officeId, fullName: `${label} fixture`, email: `${label}-${suffix}@example.invalid`,
    } });
    assert.equal(user.officeId, officeId);
    assert.ok(temporaryPassword);
    return { userId: user.userId, token: await auth(user) };
  }
  const officer = await staff("PROGRAM_OFFICER", education.officeId, "education-officer");
  const approver = await staff("PROGRAM_APPROVER", education.officeId, "education-approver");
  const other = await staff("PROGRAM_APPROVER", housing.officeId, "housing-approver");
  const { office: workspace } = await request("/offices/workspace", officer.token);
  assert.equal(workspace.officeName, "City Scholarship Office");
  await request("/offices", officer.token, { status: 403 });

  async function program(name, code, owner) {
    const { programId } = await prisma.program.create({ data: {
      programName: name, programCode: `${code}-${suffix}`, programType: "CASH_ASSISTANCE", status: "ACTIVE",
      budgetAmount: 10000, grantAmount: 1000, createdById: admin.userId, requiredDocumentTypes: ["VALID_ID"],
      criteria: { create: { criterionName: "Adult applicant", fieldName: "AGE", operator: "GREATER_THAN_OR_EQUAL", expectedValue: 18 } },
    } });
    if (owner) await request(`/offices/programs/${programId}/owner`, adminToken, { method: "PATCH", body: { officeId: owner.officeId } });
    return programId;
  }
  const programA = await program("Education Assistance", "EDUC", education);
  const programB = await program("Housing Assistance", "HOUS", housing);
  const legacy = await program("Legacy Assistance", "LEG");
  const catalog = await request(`/programs?search=${suffix}`, officer.token);
  assert.deepEqual(catalog.programs.map(row => row.programId), [programA]);
  const dswdPrograms = await request(`/programs?search=${suffix}`, dswdToken);
  assert.deepEqual(dswdPrograms.programs.map(row => row.programId), [legacy]);

  const { barangayId } = await prisma.barangay.create({ data: { barangayName: "Office tests " + suffix, city: "Cebu", province: "Cebu" } });
  const { beneficiaryId } = await prisma.beneficiary.create({ data: {
    firstName: "Test", lastName: "Applicant", birthDate: new Date("1990-01-01"), sex: "FEMALE",
    address: "Fixture only", barangayId, status: "ACTIVE",
  } });
  const { documentId } = await prisma.beneficiaryDocument.create({ data: {
    beneficiaryId, uploadedByBeneficiaryId: beneficiaryId, documentType: "VALID_ID", originalFileName: "fixture.pdf",
    mimeType: "application/pdf", fileSize: 12, checksum: "0".repeat(64), filePath: "test-only/fixture.pdf",
  } });
  const submit = programId => prisma.$transaction(tx => submitBeneficiaryEnrollment(tx, beneficiaryId, programId));
  const { enrollment: first, notifications } = await submit(programA);
  const { enrollment: second } = await submit(programB);
  const fixtureStaff = new Set([admin.userId, officer.userId, approver.userId, other.userId, dswd.userId]);
  assert.deepEqual(notifications.filter(row => fixtureStaff.has(row.userId)).map(row => row.userId).sort(), [admin.userId, officer.userId, approver.userId].sort());
  const firstPath = `/enrollments/${first.enrollmentId}`;
  const secondPath = `/enrollments/${second.enrollmentId}`;
  await request(firstPath, other.token, { status: 404 });
  await request(firstPath, dswdToken, { status: 404 });
  await request(firstPath + "/start-review", approver.token, { method: "POST", status: 403 });
  await request(firstPath + "/start-review", officer.token, { method: "POST" });
  await request(firstPath + "/approve", officer.token, { method: "POST", body: {}, status: 403 });
  await request(firstPath + "/approve", approver.token, { method: "POST", body: {}, status: 409 });
  await request(firstPath + `/documents/${documentId}/review`, officer.token, { method: "POST", body: { decision: "ACCEPTED" } });
  const housingApplication = await request(secondPath, other.token);
  assert.equal(housingApplication.enrollment.beneficiary.documents[0].reviewStatus, "SUBMITTED");
  const approved = await request(firstPath + "/approve", approver.token, { method: "POST", body: {} });
  assert.equal(approved.enrollment.status, "APPROVED");

  const report = await request(`/reports/programs/${programA}/beneficiaries`, officer.token);
  assert.equal(report.report.total, 1);
  await request(`/reports/programs/${programA}/beneficiaries`, other.token, { status: 404 });
  const auditQuery = "/audit-logs?action=ENROLLMENT_APPROVED";
  const { auditLogs } = await request(auditQuery, officer.token);
  assert.equal(auditLogs.length, 1);
  assert.equal(auditLogs[0].recordId, first.enrollmentId);
  assert.equal(auditLogs[0].user.userId, approver.userId);
  assert.deepEqual((await request(auditQuery, other.token)).auditLogs, []);
  assert.deepEqual((await request("/audit-logs/export?action=ENROLLMENT_APPROVED", other.token)).auditLogs, []);
  await request(`/audit-logs/${auditLogs[0].auditId}`, other.token, { status: 404 });
  assert.ok((await request(auditQuery, adminToken)).auditLogs.some(row => row.auditId === auditLogs[0].auditId));

  const day = new Date();
  const { distributionId } = await prisma.distribution.create({ data: {
    programId: programA, barangayId, createdById: admin.userId, title: "Education cash pickup", distributionDate: day,
    startTime: new Date("1970-01-01T01:00:00Z"), endTime: new Date("1970-01-01T02:00:00Z"),
    slotDurationMinutes: 60, location: "City Hall", status: "OPEN",
  } });
  const { slotId } = await prisma.distributionSlot.create({ data: {
    distributionId, sessionId: randomUUID(), sessionLabel: "Morning", location: "City Hall",
    slotStart: day, slotEnd: new Date(+day + 3600000), capacity: 4,
  } });
  const { scheduleId } = await prisma.schedule.create({ data: {
    distributionId, beneficiaryId, slotId, queueNumber: 1, status: "CHECKED_IN",
  } });
  const { allocationId } = await prisma.distributionAllocation.create({ data: {
    distributionId, beneficiaryId, enrollmentId: first.enrollmentId, amount: 1000, allocationStatus: "ALLOCATED",
    allocatedById: admin.userId, allocatedAt: day,
  } });
  const { claimId } = await prisma.claim.create({ data: {
    distributionId, beneficiaryId, scheduleId, allocationId, claimStatus: "VERIFIED",
    qrVerified: true, verifiedAt: day, verifiedById: admin.userId,
  } });
  const distributionPath = `/distributions/${distributionId}`;
  const events = await request(`/distributions?barangayId=${barangayId}`, approver.token);
  assert.equal(events.distributions[0].program.officeId, education.officeId);
  assert.deepEqual((await request(`/distributions?barangayId=${barangayId}`, other.token)).distributions, []);
  await request(`/reports${distributionPath}/summary`, officer.token);
  await request(`/reports${distributionPath}/summary`, other.token, { status: 404 });
  const queue = await request(distributionPath + "/creditable-claims", approver.token);
  assert.equal(queue.claims[0].claimId, claimId);
  await request(distributionPath + "/creditable-claims", other.token, { status: 404 });
  const creditPath = distributionPath + `/claims/${claimId}/credit`;
  const attempt = { method: "POST", body: {}, headers: { "Idempotency-Key": randomUUID() } };
  await request(creditPath, officer.token, { ...attempt, status: 403 });
  await request(creditPath, approver.token, { ...attempt, status: 201 });
  const credit = await prisma.transaction.findFirstOrThrow({ where: { claimId, transactionType: "BENEFIT_CREDIT" } });
  assert.equal(credit.amount.toNumber(), 1000);
  const scopedAudit = await request("/audit-logs?action=SIMULATED_BENEFIT_CREDIT_COMPLETED", officer.token);
  assert.ok(scopedAudit.auditLogs.some(row => row.recordId === credit.transactionId));

  const contactNumber = "+639" + randomInt(1e8, 1e9);
  const link = await prisma.mobileBeneficiaryAccount.create({ data: {
    beneficiaryId, barangayId, firstName: "Test", lastName: "Applicant", birthDate: new Date("1990-01-01"),
    issuer: "garantiyaid:phone-login", subject: randomUUID(), status: "LINKED", identityStatus: "APPROVED",
  } });
  const account = await prisma.beneficiaryMobileAccount.create({
    data: { linkId: link.accountId, registration: {}, contactNumber, verifiedAt: day },
    include: { link: { include: { beneficiary: true } } },
  });
  const { accessToken: mobileToken } = await issueMobileSession(prisma, account, "MOBILE_PHONE_AUTHENTICATED");
  const readMobile = path => request("/mobile/beneficiaries/me" + path, mobileToken);
  const { pickups } = await readMobile("/wallet");
  const pickup = pickups.find(row => row.distributionId === distributionId);
  assert.equal(pickup.program.officeName, "City Scholarship Office");
  assert.equal(pickup.location, "City Hall");
  const { enrollments } = await readMobile("/overview");
  assert.equal(enrollments.find(row => row.id === second.enrollmentId).program.officeName, "City Housing Office");
  const catalogPage = await readMobile("/document-requirements?pageSize=20");
  const remainingPages = await Promise.all(Array.from({ length: catalogPage.pagination.totalPages - 1 }, (_, index) =>
    readMobile(`/document-requirements?pageSize=20&page=${index + 2}`)));
  const available = [catalogPage, ...remainingPages].flatMap(page => page.programs);
  assert.equal(available.find(row => row.id === programA).officeName, "City Scholarship Office");
  assert.equal(available.find(row => row.id === legacy).officeName, null);

  socket = connectSocket(new URL(origin).origin + MOBILE_REALTIME_NAMESPACE, {
    auth: { token: mobileToken }, transports: ["websocket"], reconnection: false,
  });
  const updates = [];
  socket.on(MOBILE_REALTIME_EVENT, event => updates.push(event.data));
  await once(socket, "realtime.ready", { signal: AbortSignal.timeout(5_000) });
  const notificationCount = await prisma.notification.count({ where: { beneficiaryId } });
  const refresh = once(socket, MOBILE_REALTIME_EVENT, { signal: AbortSignal.timeout(5_000) }).then(async () => {
    const updated = await readMobile("/wallet");
    assert.equal(updated.pickups.find(row => row.distributionId === distributionId).program.officeName, "City Education and Scholarship Office");
  });
  const officePath = `/offices/${education.officeId}`;
  const officeName = "City Education and Scholarship Office";
  await Promise.all([refresh, request(officePath, adminToken, { method: "PATCH", body: { officeName, officeCode: education.officeCode } })]);
  await request(officePath, adminToken, { method: "PATCH", body: { officeName, officeCode: education.officeCode + "-2" } });
  const barrier = once(socket, "test.barrier", { signal: AbortSignal.timeout(5_000) });
  io.of(MOBILE_REALTIME_NAMESPACE).emit("test.barrier");
  await barrier;
  assert.deepEqual(updates.map(({ type, notificationId }) => [type, notificationId]), [["PROGRAM_UPDATED", null]]);
  assert.equal(await prisma.notification.count({ where: { beneficiaryId } }), notificationCount);
});
