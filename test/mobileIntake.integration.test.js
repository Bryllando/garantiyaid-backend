import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { config } from "dotenv";
import pg from "pg";

test("private mobile intake, scoped review, biometric match, and burial drafts", {
  skip: process.env.RUN_MOBILE_INTAKE_INTEGRATION !== "1",
}, async t => {
  config({ quiet: true });
  const db = new URL(process.env.DATABASE_URL);
  assert.ok(["localhost", "127.0.0.1"].includes(db.hostname), "Use a loopback PostgreSQL instance.");
  const schema = `mobile_intake_test_${randomUUID().replaceAll("-", "")}`;
  const connection = new pg.Client({ connectionString: db.href });
  await connection.connect();
  await connection.query(`CREATE SCHEMA "${schema}"`);
  const uploadRoot = await mkdtemp(path.join(tmpdir(), "garantiyaid-intake-test-"));
  let server, prisma;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    await prisma?.$disconnect();
    await connection.query(`DROP SCHEMA "${schema}" CASCADE`);
    await connection.end();
    await rm(uploadRoot, { recursive: true });
  });
  db.searchParams.set("schema", schema);
  db.searchParams.set("options", `-c search_path=${schema}`);
  Object.assign(process.env, { DATABASE_URL: db.href, NODE_ENV: "test", UPLOAD_ROOT: uploadRoot,
    FIELD_ENCRYPTION_KEY: "01".repeat(32), MOBILE_AUTH_MODE: "DEVELOPMENT", MOBILE_AUTH_SECRET: "fixture secret used only by this mobile intake test" });
  const migration = spawnSync(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "deploy"], { encoding: "utf8", timeout: 60_000 });
  assert.equal(migration.status, 0, migration.stderr);
  const { TransactionPrismaPg } = await import("../src/lib/transactionPgAdapter.js");
  const { default: generated } = await import("../src/generated/prisma/index.js");
  globalThis.prisma = prisma = new generated.PrismaClient({ adapter: new TransactionPrismaPg({ connectionString: db.href }, { schema }) });
  const { default: app } = await import("../src/app.js");
  const { env } = await import("../src/config/env.js");
  const { issueAccessToken } = await import("../src/modules/auth/auth.service.js");
  const { encryptBiometricTemplate } = await import("../src/modules/biometrics/biometric.service.js");
  env.biometricProcessorMode = "REMOTE";
  env.biometricServiceUrl = "https://fixture.invalid";
  const embedding = [1, ...Array(511).fill(0)];
  const antiSpoofChecks = [];
  const transport = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (String(url) !== "https://fixture.invalid/represent") return transport(url, options);
    antiSpoofChecks.push(options.body.get("anti_spoofing"));
    return Response.json({ results: [{ embedding, is_real: true }] });
  });
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}/api/v1`;
  async function request(endpoint, token, body) {
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    if (body && !(body instanceof FormData)) headers["Content-Type"] = "application/json";
    const response = await fetch(origin + endpoint, { method: body ? "POST" : "GET", headers, body: body instanceof FormData ? body : JSON.stringify(body) });
    const value = response.headers.get("content-type")?.includes("application/json") ? await response.json() : { data: await response.arrayBuffer() };
    return { status: response.status, ...value };
  }
  const barangays = await Promise.all(["Inside", "Outside"].map(barangayName => prisma.barangay.create({ data: { barangayName, city: "Fixture city", province: "Fixture province" } })));
  const [{ barangayId }] = barangays;
  async function staff(role, location, label) {
    const user = await prisma.user.create({ data: { fullName: `Fixture ${label}`, username: label, employeeId: label, email: `${label}@example.invalid`, passwordHash: "fixture", role, barangayId: location } });
    return { user, token: (await issueAccessToken(user, { ipAddress: "127.0.0.1" })).accessToken };
  }
  const admin = await staff("SYSTEM_ADMIN", barangayId, "fixture_admin");
  const facilitator = await staff("BARANGAY_FACILITATOR", barangayId, "fixture_worker");
  const outsider = await staff("BARANGAY_FACILITATOR", barangays[1].barangayId, "fixture_other");
  const person = { firstName: "Ana", lastName: "Fixture", birthDate: "1990-01-12", barangayId, sex: "FEMALE", address: "Synthetic address" };
  const contactNumber = "+639170000001";
  const registration = await request("/mobile/auth/register", null, { ...person, contactNumber, sex: "female" });
  assert.equal(registration.status, 201, registration.error?.message);
  const verify = await request("/mobile/auth/otp/verify", null, { contactNumber, purpose: "register", code: registration.data.developmentOtp });
  assert.equal(verify.status, 200, verify.error?.message);
  const mobile = verify.data.accessToken;
  const image = new Blob([Buffer.from([0xff, 0xd8, 0xff, ...Array(512).fill(1)])], { type: "image/jpeg" });
  function submit(details) {
    const form = new FormData();
    form.append("submission", JSON.stringify(details));
    form.append("documents", image, "fixture.jpg");
    if (details.kind === "REGISTRATION") form.append("selfie", image, "selfie.jpg");
    return request("/mobile/intakes", mobile, form);
  }
  const intakeInput = { kind: "REGISTRATION", details: person, documents: [{ documentType: "VALID_ID" }], photoIdIndex: 0, consentVersion: "mobile-intake-selfie-v1", consentGiven: true };
  const submitted = await submit(intakeInput);
  assert.equal(submitted.status, 200, JSON.stringify(submitted.error));
  const { intakeId, files } = submitted.data.intake;
  const route = `/mobile-account-requests/intakes/${intakeId}`;
  const decision = `/mobile-account-requests/${intakeId}/decision`;
  assert.equal(await prisma.beneficiary.count(), 0);
  assert.equal(await prisma.beneficiaryDocument.count(), 0);
  assert.equal((await submit(intakeInput)).data.intake.revision, 1);
  assert.equal((await request("/mobile-account-requests/summary", facilitator.token)).data.pendingCount, 1);
  const notices = (await request("/staff-notifications", facilitator.token)).data;
  assert.equal(notices.unreadCount, 1);
  assert.ok(notices.notifications[0].targetPath.includes(intakeId));
  assert.equal((await request(route, outsider.token)).status, 404);
  assert.equal((await request(`${route}/documents/${files[0].fileId}`, outsider.token)).status, 404);
  assert.equal((await request(`${route}/documents/${files[0].fileId}`, facilitator.token)).status, 200);
  assert.equal((await request(`${route}/selfie`, facilitator.token)).status, 403);
  assert.equal((await request(`${route}/selfie`, admin.token)).status, 200);

  const { beneficiaryId } = await prisma.beneficiary.create({ data: { ...person, birthDate: new Date(person.birthDate) } });
  const { consentId } = await prisma.biometricConsent.create({ data: { beneficiaryId, recordedById: admin.user.userId, consentVersion: "fixture-v1", consentGiven: true, consentedAt: new Date(), retentionUntil: new Date(Date.now() + 60_000) } });
  await prisma.biometricData.create({ data: { beneficiaryId, consentId, enrolledById: admin.user.userId, insightfaceModel: "ArcFace", faceEmbedding: encryptBiometricTemplate(embedding, beneficiaryId, consentId), livenessPassed: true } });
  const account = (await request(`/mobile-account-requests/${intakeId}`, admin.token)).data.account;
  const approval = { decision: "LINK", beneficiaryId, revision: account.revision, confirmedIdentity: true, note: "Synthetic identity reviewed." };
  assert.equal((await request(decision, admin.token, { ...approval, intakeRevision: 1 })).error.code, "INTAKE_FACE_REVIEW_REQUIRED");
  const idMatch = await request(`${route}/face-check`, facilitator.token, { revision: 1 });
  assert.equal(idMatch.data.result, "MATCHED");
  assert.equal(idMatch.data.source, "PHOTO_ID");
  assert.equal((await request(decision, admin.token, { ...approval, intakeRevision: idMatch.data.revision })).error.code, "INTAKE_FACE_REVIEW_REQUIRED");
  const match = await request(`${route}/face-check`, facilitator.token, { revision: idMatch.data.revision, beneficiaryId });
  assert.equal(match.data.source, "EXISTING_FACE");
  assert.equal(match.data.result, "MATCHED");
  assert.deepEqual(antiSpoofChecks, ["false", "true", "true"]);
  const receipts = await Promise.all([1, 2].map(() => request(decision, admin.token, { ...approval, intakeRevision: match.data.revision })));
  assert.deepEqual(receipts.map(item => item.status).sort(), [200, 409]);
  assert.equal(await prisma.beneficiaryDocument.count({ where: { beneficiaryId } }), 1);
  assert.equal((await request(`${route}/selfie`, admin.token)).status, 410);
  assert.equal((await request("/mobile/intakes", mobile)).data.intakes[0].status, "COMPLETED");

  const burial = await submit({ kind: "BURIAL", intakeId: randomUUID(), details: { deceasedName: "Burial fixture", deathDate: "2020-01-01", relationship: "Relative", purpose: "Synthetic application" }, documents: [{ documentType: "OTHER", documentName: "Death certificate" }] });
  assert.equal(burial.status, 200, JSON.stringify(burial.error));
  const burialRoute = `/mobile-account-requests/intakes/${burial.data.intake.intakeId}/burial-review`;
  const returned = await request(burialRoute, facilitator.token, { decision: "RETURN", revision: 1, note: "Provide a clearer image.", targets: [burial.data.intake.files[0].fileId] });
  assert.equal(returned.status, 200, JSON.stringify(returned.error));
  assert.equal((await request("/mobile/intakes", mobile)).data.intakes[0].correction.note, "Provide a clearer image.");
  const again = await submit({ kind: "BURIAL", intakeId: burial.data.intake.intakeId, revision: 2, details: burial.data.intake.details, documents: [{ documentType: "OTHER", documentName: "Death certificate" }] });
  assert.equal(again.status, 200, JSON.stringify(again.error));
  const imported = await request(burialRoute, facilitator.token, { decision: "CREATE", revision: 3, office: { receivingOffice: "Fixture office", receivingAddress: "Synthetic address", sendingOffice: "Fixture office", signatoryName: "Fixture reviewer", signatoryPosition: "Fixture role" } });
  assert.equal(imported.status, 200, JSON.stringify(imported.error));
  const referral = await prisma.burialReferral.findUniqueOrThrow({ where: { referralId: imported.data.referralId } });
  assert.equal(referral.status, "DRAFT");
  assert.equal(referral.beneficiaryId, beneficiaryId);
  assert.equal(referral.attachments.length, 1);
  assert.equal((await request("/mobile-account-requests/summary", facilitator.token)).data.pendingCount, 0);
});
