import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { config } from "dotenv";
import pg from "pg";
import { io as connectSocket } from "socket.io-client";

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
  let server, prisma, io;
  t.after(async () => {
    if (io) await new Promise(resolve => io.close(resolve));
    else if (server) await new Promise(resolve => server.close(resolve));
    await prisma?.$disconnect();
    await connection.query(`DROP SCHEMA "${schema}" CASCADE`);
    await connection.end();
    await rm(uploadRoot, { recursive: true });
  });
  db.searchParams.set("schema", schema);
  db.searchParams.set("options", `-c search_path=${schema}`);
  Object.assign(process.env, { DATABASE_URL: db.href, NODE_ENV: "test", UPLOAD_ROOT: uploadRoot, AUTH_RATE_LIMIT_PER_15_MINUTES: "100",
    DEV_QUICK_LOGIN_ENABLED: "false", FIELD_ENCRYPTION_KEY: "01".repeat(32), MOBILE_AUTH_MODE: "DEVELOPMENT", MOBILE_AUTH_SECRET: "fixture secret used only by this mobile intake test",
    MOBILE_PUSH_MODE: "EXPO", BIOMETRIC_RATE_LIMIT_PER_15_MINUTES: "100" });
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
  let captureEmbedding = embedding;
  let portraitEmbedding, unreadablePortrait = false, liveCapture = true;
  const antiSpoofChecks = [];
  const transport = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (String(url) !== "https://fixture.invalid/represent") return transport(url, options);
    const antiSpoofing = options.body.get("anti_spoofing");
    antiSpoofChecks.push(antiSpoofing);
    assert.equal(options.body.get("max_faces"), antiSpoofing === null ? "1" : "2");
    assert.equal(options.body.get("detector_backend"), antiSpoofing === null ? "retinaface" : "opencv");
    const primary = { embedding: antiSpoofing === null ? portraitEmbedding ?? captureEmbedding : captureEmbedding,
      facial_area: { w: 90, h: 120 }, is_real: antiSpoofing === null || liveCapture };
    const ghost = { embedding: [0, 1, ...Array(510).fill(0)], facial_area: { w: 20, h: 25 } };
    return Response.json({ results: antiSpoofing === null ? (unreadablePortrait ? [] : [ghost, primary]) : [primary] });
  });
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}/api/v1`;
  async function request(endpoint, token, body, method = body ? "POST" : "GET", replayKey) {
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    if (body && !(body instanceof FormData)) headers["Content-Type"] = "application/json";
    if (body && (endpoint.endsWith("/allocations") || endpoint.startsWith("/burial-referrals"))) headers["Idempotency-Key"] = replayKey ?? randomUUID();
    const response = await fetch(origin + endpoint, { method, headers, body: body instanceof FormData ? body : JSON.stringify(body) });
    const value = response.headers.get("content-type")?.includes("application/json") ? await response.json() : { data: await response.arrayBuffer() };
    return { status: response.status, ...value };
  }
  const barangays = await Promise.all(["Inside", "Outside"].map(barangayName => prisma.barangay.create({ data: { barangayName, city: "Fixture city", province: "Fixture province" } })));
  const [{ barangayId }] = barangays;
  async function staff(role, location, label) {
    const user = await prisma.user.create({ data: { fullName: `Fixture ${label}`, username: role === "DSWD_STAFF" ? null : label, employeeId: label, email: `${label}@example.invalid`, passwordHash: "fixture", role, barangayId: location } });
    return { user, token: (await issueAccessToken(user, { ipAddress: "127.0.0.1" })).accessToken };
  }
  const admin = await staff("SYSTEM_ADMIN", barangayId, "fixture_admin");
  const dswd = await staff("DSWD_STAFF", barangayId, "fixture_dswd");
  const facilitator = await staff("BARANGAY_FACILITATOR", barangayId, "fixture_worker");
  const outsider = await staff("BARANGAY_FACILITATOR", barangays[1].barangayId, "fixture_other");
  const programData = { programType: "CASH_ASSISTANCE", grantAmount: 1000, budgetAmount: 10000, status: "ACTIVE", createdById: admin.user.userId,
    criteria: { create: { criterionName: "Adult applicant", fieldName: "AGE", operator: "GREATER_THAN_OR_EQUAL", expectedValue: 18 } } };
  const { programId } = await prisma.program.create({ data: { ...programData, programName: "Fixture application", programCode: "INTAKE", requiredDocumentTypes: ["VALID_ID"] } });
  const { programId: secondProgramId } = await prisma.program.create({ data: { ...programData, programName: "Fixture named requirement", programCode: "NAMED", requiredDocumentTypes: ["OTHER"], otherRequiredDocumentNames: ["Certificate of residency"] } });
  const { programId: upcomingProgramId } = await prisma.program.create({ data: { ...programData, programName: "Fixture upcoming", programCode: "UPCOMING", applicationStartDate: new Date("2099-01-01") } });
  const person = { firstName: "Ana", lastName: "Fixture", birthDate: "1990-01-12", barangayId, sex: "FEMALE", address: "Synthetic address" };
  const contactNumber = "+639170000001";
  const registration = await request("/mobile/auth/register", null, { ...person, contactNumber, sex: "female" });
  assert.equal(registration.status, 201, registration.error?.message);
  const verify = await request("/mobile/auth/otp/verify", null, { contactNumber, purpose: "register", code: registration.data.developmentOtp });
  assert.equal(verify.status, 200, verify.error?.message);
  const mobile = verify.data.accessToken;
  const waitingList = await request("/mobile-account-requests?status=PENDING", facilitator.token);
  const [waiting] = waitingList.data.accounts;
  assert.equal(waiting.awaitingEvidence, true);
  assert.equal(Object.hasOwn(waiting, "phoneLogin"), false);
  const verifiedContact = { mobileNumber: contactNumber, mobileVerified: true, email: null, emailVerified: false };
  assert.deepEqual(waiting.contact, verifiedContact);
  const requestPath = `/mobile-account-requests/${waiting.accountId}`;
  assert.deepEqual((await request(requestPath, facilitator.token)).data.account.contact, verifiedContact);
  assert.equal((await request(requestPath, outsider.token)).status, 404);
  assert.equal((await request("/mobile-account-requests?status=PENDING", outsider.token)).data.accounts.length, 0);
  const login = await prisma.beneficiaryMobileAccount.findUniqueOrThrow({ where: { linkId: waiting.accountId } });
  await prisma.beneficiaryMobileAccount.update({ where: { accountId: login.accountId }, data: { verifiedAt: null } });
  const hiddenContact = { mobileNumber: null, mobileVerified: false, email: null, emailVerified: false };
  assert.deepEqual((await request(requestPath, facilitator.token)).data.account.contact, hiddenContact);
  assert.deepEqual((await request("/mobile-account-requests?status=PENDING", facilitator.token)).data.accounts[0].contact, hiddenContact);
  await prisma.beneficiaryMobileAccount.update({ where: { accountId: login.accountId }, data: { verifiedAt: login.verifiedAt } });
  const decision = `/mobile-account-requests/${waiting.accountId}/decision`;
  const staffVerification = { confirmedIdentity: true, note: "Synthetic identity reviewed." };
  const earlyRegistration = await request(decision, facilitator.token, { ...staffVerification, decision: "REGISTER_AND_LINK", beneficiary: person, revision: waiting.revision });
  assert.equal(earlyRegistration.error?.code, "MOBILE_REGISTRATION_EVIDENCE_REQUIRED");
  assert.equal(await prisma.beneficiary.count(), 0);
  const { beneficiaryId } = await prisma.beneficiary.create({ data: { ...person, birthDate: new Date(person.birthDate) } });
  const earlyLink = await request(decision, facilitator.token, { ...staffVerification, decision: "LINK", beneficiaryId, revision: waiting.revision });
  assert.equal(earlyLink.error?.code, "MOBILE_REGISTRATION_EVIDENCE_REQUIRED");
  const image = new Blob([Buffer.from([0xff, 0xd8, 0xff, ...Array(512).fill(1)])], { type: "image/jpeg" });
  function submit(details, token = mobile) {
    const form = new FormData();
    form.append("submission", JSON.stringify(details));
    const names = details.kind === "REGISTRATION" ? ["photo-id.jpg", "birth-certificate.jpg"] : details.documents.map(() => "fixture.jpg");
    for (const name of names) form.append("documents", image, name);
    if (details.kind === "REGISTRATION") form.append("selfie", image, "selfie.jpg");
    return request("/mobile/intakes", token, form);
  }
  const programCatalog = await request("/mobile/beneficiaries/me/document-requirements", mobile);
  assert.ok(programCatalog.data.programs.some(program => program.id === programId), JSON.stringify(programCatalog.error));
  assert.ok(!programCatalog.data.programs.some(program => program.id === upcomingProgramId));
  const staffCatalog = await request("/programs?acceptingApplications=true", facilitator.token);
  assert.deepEqual(staffCatalog.data.programs.map(program => program.programId).sort(), programCatalog.data.programs.map(program => program.id).sort());
  const applicationPath = "/mobile/beneficiaries/me/enrollments";
  const referralListPath = "/mobile/beneficiaries/me/burial-referrals";
  assert.equal((await request(applicationPath, mobile, { programId })).error.code, "LINK_REQUIRED");
  assert.equal((await request(referralListPath, mobile)).error.code, "LINK_REQUIRED");
  assert.equal((await submit({ kind: "PROFILE_CHANGE", intakeId: randomUUID(),
    details: { changes: { address: "Another address" }, reason: "Correct the fixture address." }, documents: [] })).error.code, "LINK_REQUIRED");
  assert.equal((await request(referralListPath + "/" + randomUUID() + "/letter.pdf", mobile)).error.code, "LINK_REQUIRED");
  const pickupFace = { consentGiven: true, consentVersion: "v1.0" };
  assert.ok((await request("/mobile/beneficiaries/me", mobile)).data.serverFeatures.includes("registration_face_enrollment"));
  const intakeInput = { kind: "REGISTRATION", details: person, programId, documents: [{ documentType: "VALID_ID" }, { documentType: "BIRTH_CERTIFICATE" }], photoIdIndex: 0, consentVersion: "mobile-intake-selfie-v1", consentGiven: true, pickupFace };
  const submitted = await submit({ ...intakeInput, details: { ...person, contactNumber: "+639190099001", email: "unverified@example.invalid" } });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.error));
  const { intakeId, files } = submitted.data.intake;
  assert.equal(intakeId, waiting.accountId);
  const route = `/mobile-account-requests/intakes/${intakeId}`;
  assert.equal(await prisma.beneficiary.count(), 1);
  assert.equal(await prisma.beneficiaryDocument.count(), 0);
  assert.equal(await prisma.enrollment.count(), 0);
  assert.equal(submitted.data.intake.details.program.programId, programId);
  assert.equal(submitted.data.intake.details.contactNumber, contactNumber);
  assert.equal(submitted.data.intake.details.email, null);
  const onMobile = (await request("/mobile/intakes", mobile)).data.intakes.find(item => item.intakeId === intakeId);
  assert.equal(onMobile.details.contactNumber, contactNumber);
  assert.equal(onMobile.details.email, null);
  const staffIntake = (await request(route, facilitator.token)).data.intake;
  assert.equal(staffIntake.details.contactNumber, contactNumber);
  assert.equal(staffIntake.details.email, null);
  assert.equal(Object.hasOwn(staffIntake.account, "phoneLogin"), false);
  assert.equal((await submit(intakeInput)).data.intake.revision, 1);
  assert.equal((await submit({ ...intakeInput, pickupFace: { ...pickupFace, consentGiven: false } })).status, 409);
  assert.equal((await request("/mobile-account-requests/summary", facilitator.token)).data.pendingCount, 1);
  const notices = (await request("/staff-notifications", facilitator.token)).data;
  assert.equal(notices.unreadCount, 1);
  assert.ok(notices.notifications[0].targetPath.includes(intakeId));
  assert.equal((await request(route, outsider.token)).status, 404);
  assert.equal((await request(`${route}/documents/${files[0].fileId}`, outsider.token)).status, 404);
  assert.equal((await request(`${route}/documents/${files[0].fileId}`, facilitator.token)).status, 200);
  assert.equal((await request(`${route}/selfie`, facilitator.token)).status, 403);
  assert.equal((await request(`${route}/selfie`, admin.token)).status, 200);

  const { consentId } = await prisma.biometricConsent.create({ data: { beneficiaryId, recordedById: admin.user.userId, consentVersion: "v1.0", consentGiven: true, consentedAt: new Date(), retentionUntil: new Date(Date.now() + 3_600_000) } });
  await prisma.biometricData.create({ data: { beneficiaryId, consentId, enrolledById: admin.user.userId, insightfaceModel: "ArcFace", faceEmbedding: encryptBiometricTemplate(embedding, beneficiaryId, consentId), livenessPassed: true } });
  const account = (await request(`/mobile-account-requests/${intakeId}`, admin.token)).data.account;
  assert.equal(account.awaitingEvidence, false);
  const approval = { ...staffVerification, decision: "LINK", beneficiaryId, revision: account.revision };
  assert.equal((await request(decision, admin.token, { ...approval, intakeRevision: 1 })).error.code, "INTAKE_FACE_REVIEW_REQUIRED");
  const idMatch = await request(`${route}/face-check`, facilitator.token, { revision: 1 });
  assert.equal(idMatch.data.result, "MATCHED");
  assert.equal(idMatch.data.source, "PHOTO_ID");
  assert.equal((await request(decision, admin.token, { ...approval, intakeRevision: idMatch.data.revision })).error.code, "INTAKE_FACE_REVIEW_REQUIRED");
  const match = await request(`${route}/face-check`, facilitator.token, { revision: idMatch.data.revision, beneficiaryId });
  assert.equal(match.data.source, "EXISTING_FACE");
  assert.equal(match.data.result, "MATCHED");
  assert.deepEqual(antiSpoofChecks, [null, "true", "true"]);
  const receipts = await Promise.all([1, 2].map(() => request(decision, admin.token, { ...approval, intakeRevision: match.data.revision })));
  assert.deepEqual(receipts.map(item => item.status).sort(), [200, 409]);
  assert.equal(await prisma.beneficiaryDocument.count({ where: { beneficiaryId } }), 2);
  const application = await prisma.enrollment.findUniqueOrThrow({ where: { beneficiaryId_programId: { beneficiaryId, programId } } });
  assert.equal(application.status, "PENDING");
  assert.equal(receipts.find(result => result.status === 200).data.account.registrationProgram.application.enrollmentId, application.enrollmentId);
  const officialRecord = await request(`/beneficiaries/${beneficiaryId}`, facilitator.token);
  assert.equal(officialRecord.data.beneficiary.contactNumber, contactNumber);
  assert.equal(receipts.find(result => result.status === 200).data.contactMismatch, undefined);
  assert.equal(officialRecord.data.beneficiary.registrationProgram.programName, "Fixture application");
  assert.equal(officialRecord.data.beneficiary.registrationProgram.application.status, "PENDING");
  assert.equal(application.submittedFromMobile, true);
  assert.equal(application.submittedById, null);
  const retry = await request(applicationPath, mobile, { programId });
  assert.equal(retry.data?.enrollmentId, application.enrollmentId, JSON.stringify(retry.error));
  assert.equal(await prisma.enrollment.count({ where: { beneficiaryId } }), 1);
  const enrollmentReview = await request(`/enrollments/${application.enrollmentId}`, admin.token);
  assert.equal(enrollmentReview.data?.enrollment.submittedFromMobile, true, JSON.stringify(enrollmentReview.error));
  const visibleDocuments = await request(`/beneficiaries/${beneficiaryId}/documents`, facilitator.token);
  const officialFiles = visibleDocuments.data?.documents;
  assert.deepEqual(officialFiles?.map(file => file.originalFileName).sort(), ["birth-certificate.jpg", "photo-id.jpg"], JSON.stringify(visibleDocuments.error));
  const photoId = officialFiles.find(file => file.documentType === "VALID_ID");
  assert.equal(photoId.uploadedByBeneficiaryId, beneficiaryId);
  assert.equal(photoId.mimeType, "image/jpeg");
  const download = await request(`/beneficiaries/${beneficiaryId}/documents/${photoId.documentId}/download`, facilitator.token);
  assert.equal(download.status, 200);
  assert.deepEqual(download.data, await image.arrayBuffer());

  const linkedProfile = (await request("/mobile/beneficiaries/me", mobile)).data;
  assert.equal(linkedProfile.identityStatus, "APPROVED");
  assert.equal(linkedProfile.isVerified, true);
  const linkedIdentity = await prisma.mobileBeneficiaryAccount.findUniqueOrThrow({ where: { accountId: waiting.accountId } });
  assert.equal(linkedIdentity.identityDocumentId, photoId.documentId);
  assert.equal(linkedIdentity.identityConsentId, null);
  assert.equal(photoId.reviewStatus, "ACCEPTED");
  assert.equal(photoId.reviewedById, admin.user.userId);
  assert.ok(photoId.reviewedAt);
  assert.equal(officialFiles.find(file => file.documentType === "BIRTH_CERTIFICATE").reviewStatus, "SUBMITTED");
  assert.equal(await prisma.biometricConsent.count({ where: { beneficiaryId } }), 1);
  assert.equal((await prisma.biometricData.findUniqueOrThrow({ where: { beneficiaryId } })).selfEnrolled, false);
  const automaticLink = await prisma.auditLog.findFirstOrThrow({ where: { action: "MOBILE_ACCOUNT_LINKED", recordId: waiting.accountId } });
  assert.equal(automaticLink.details.identityAutoApproved, true);
  assert.equal(automaticLink.details.contactSource, "MOBILE_VERIFIED");
  assert.equal(automaticLink.details.contactNumber, contactNumber);
  assert.equal(automaticLink.details.faceCheckSource, "EXISTING_FACE");
  assert.equal(automaticLink.details.identityDocumentId, photoId.documentId);
  const autoNotices = (await request("/mobile/beneficiaries/me/notifications", mobile)).data;
  assert.equal(autoNotices.filter(notice => notice.title === "Identity approved").length, 1);

  const reviewPath = `/enrollments/${application.enrollmentId}`;
  const started = await request(`${reviewPath}/start-review`, admin.token, {});
  assert.equal(started.status, 200, JSON.stringify(started.error));
  const correction = await request(`${reviewPath}/request-correction`, admin.token, { reason: "Confirm the applicant's supporting details." });
  assert.equal(correction.status, 200, JSON.stringify(correction.error));
  const staffResubmitted = await request(`${reviewPath}/resubmit`, facilitator.token, {});
  assert.equal(staffResubmitted.data?.enrollment.submittedFromMobile, false, JSON.stringify(staffResubmitted.error));
  assert.equal(staffResubmitted.data?.enrollment.submittedById, facilitator.user.userId);

  const missing = await request(applicationPath, mobile, { programId: secondProgramId });
  assert.equal(missing.error?.code, "MISSING_REQUIRED_DOCUMENTS");
  const fileUpload = new FormData();
  fileUpload.append("documentType", "OTHER");
  fileUpload.append("documentName", "Certificate of residency");
  fileUpload.append("file", image, "residency.jpg");
  const upload = await request("/mobile/beneficiaries/me/documents", mobile, fileUpload);
  assert.equal(upload.status, 201, JSON.stringify(upload.error));
  assert.equal((await request(applicationPath, mobile, { programId: upcomingProgramId })).error.code, "PROGRAM_APPLICATION_NOT_STARTED");
  const repeatedApplications = await Promise.all([1, 2].map(() => request(applicationPath, mobile, { programId: secondProgramId })));
  const secondApplication = repeatedApplications[0];
  assert.equal(repeatedApplications[1].data?.enrollmentId, secondApplication.data?.enrollmentId);
  assert.equal(secondApplication.data?.status, "PENDING", JSON.stringify(secondApplication.error));
  const secondReviewPath = `/enrollments/${secondApplication.data.enrollmentId}`;
  const alertPath = `/enrollments?enrollment=${secondApplication.data.enrollmentId}`;
  const inboxForApplication = async actor => (await request("/staff-notifications", actor.token)).data.notifications.filter(notice => notice.targetPath === alertPath);
  for (const recipient of [admin, dswd, facilitator]) {
    const alerts = await inboxForApplication(recipient);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].message, /Ana Fixture.*Barangay Inside.*Fixture named requirement/);
  }
  assert.equal((await inboxForApplication(outsider)).length, 0);
  assert.equal((await request(secondReviewPath, outsider.token)).status, 404);
  assert.equal((await request(secondReviewPath, dswd.token)).data.enrollment.status, "PENDING");
  assert.equal((await request(`${secondReviewPath}/start-review`, dswd.token, {})).status, 200);
  assert.equal((await request(`${secondReviewPath}/request-correction`, dswd.token, { reason: "Check the submitted certificate again." })).status, 200);
  const resent = await request(applicationPath, mobile, { programId: secondProgramId });
  assert.deepEqual(resent.data, secondApplication.data);
  assert.deepEqual((await request(applicationPath, mobile, { programId: secondProgramId })).data, resent.data);
  assert.equal((await inboxForApplication(dswd)).length, 2);
  await prisma.program.update({ where: { programId: secondProgramId }, data: { applicationEndDate: new Date("2001-01-01") } });
  const closedCatalog = await request("/mobile/beneficiaries/me/document-requirements", mobile);
  const previousProgram = closedCatalog.data.programs.find(item => item.id === secondProgramId);
  assert.equal(previousProgram.status, "closed");
  assert.equal(previousProgram.acceptingApplications, false);
  assert.equal((await request(secondReviewPath, dswd.token)).data.enrollment.status, "PENDING");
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
  const mobileDraft = { decision: "CREATE", revision: 3, office: { receivingOffice: "Fixture office", receivingAddress: "Synthetic address", sendingOffice: "Fixture office", signatoryName: "Fixture reviewer", signatoryPosition: "Fixture role" } };
  assert.equal((await request(burialRoute, outsider.token, mobileDraft)).status, 404);
  const imported = await request(burialRoute, admin.token, mobileDraft);
  assert.equal(imported.status, 200, JSON.stringify(imported.error));
  const referral = await prisma.burialReferral.findUniqueOrThrow({ where: { referralId: imported.data.referralId } });
  assert.equal(referral.createdById, admin.user.userId);
  assert.equal(referral.status, "DRAFT");
  assert.equal(referral.beneficiaryId, beneficiaryId);
  assert.equal(referral.attachments.length, 1);
  assert.equal((await request("/mobile-account-requests/summary", facilitator.token)).data.pendingCount, 0);

  const newPerson = { ...person, firstName: "Nora", lastName: "New Applicant" };
  const newNumber = "+639170000002";
  const newSignup = await request("/mobile/auth/register", null, { ...newPerson, contactNumber: newNumber });
  const newLogin = await request("/mobile/auth/otp/verify", null, { contactNumber: newNumber, purpose: "register", code: newSignup.data.developmentOtp });
  const { accessToken } = newLogin.data;
  await prisma.program.update({ where: { programId: secondProgramId }, data: { applicationEndDate: null } });
  const newSubmission = await submit({ ...intakeInput, details: newPerson, programId: secondProgramId }, accessToken);
  assert.equal(newSubmission.status, 200, JSON.stringify(newSubmission.error));
  const newIntake = newSubmission.data.intake;
  const newAccountPath = `/mobile-account-requests/${newIntake.intakeId}`;
  const newAccount = (await request(newAccountPath, admin.token)).data.account;
  assert.equal(newAccount.phoneVerified, true);
  const inPerson = { ...staffVerification, decision: "REGISTER_AND_LINK", beneficiary: newPerson,
    revision: newAccount.revision, intakeRevision: newIntake.revision, verificationMethod: "IN_PERSON" };
  assert.equal((await request(`${newAccountPath}/decision`, facilitator.token, inPerson)).error.code, "IN_PERSON_REVIEW_FORBIDDEN");
  const attempts = await Promise.all([1, 2].map(() => request(`${newAccountPath}/decision`, admin.token, inPerson)));
  assert.deepEqual(attempts.map(attempt => attempt.status).sort(), [200, 409]);
  assert.equal(attempts.find(attempt => attempt.status === 200).data.account.registrationProgram.application.status, "MISSING_REQUIRED_DOCUMENTS");
  const created = await prisma.mobileBeneficiaryAccount.findUniqueOrThrow({ where: { accountId: newAccount.accountId } });
  assert.equal(created.status, "LINKED");
  // The System Administrator checked the original photo ID with the person, so the identity is approved at linking.
  assert.equal(created.identityStatus, "APPROVED");
  assert.equal(await prisma.beneficiary.count({ where: { firstName: newPerson.firstName, lastName: newPerson.lastName } }), 1);
  assert.equal(await prisma.beneficiaryDocument.count({ where: { beneficiaryId: created.beneficiaryId } }), 2);
  const linkAudit = await prisma.auditLog.findFirstOrThrow({ where: { action: "MOBILE_ACCOUNT_LINKED", recordId: created.accountId } });
  assert.equal(linkAudit.userId, admin.user.userId);
  assert.equal(linkAudit.details.verificationMethod, "IN_PERSON");
  assert.equal(linkAudit.details.identityAutoApproved, true);
  assert.equal(linkAudit.details.identityCheck, "IN_PERSON");
  assert.equal(linkAudit.details.contactSource, "MOBILE_VERIFIED");
  assert.equal(linkAudit.details.verifiedMobileNumber, newNumber);
  assert.equal((await prisma.beneficiary.findUniqueOrThrow({ where: { beneficiaryId: created.beneficiaryId } })).contactNumber, newNumber);
  const inPersonPhotoId = await prisma.beneficiaryDocument.findUniqueOrThrow({ where: { documentId: created.identityDocumentId } });
  assert.equal(inPersonPhotoId.reviewStatus, "ACCEPTED");
  assert.equal(inPersonPhotoId.reviewedById, admin.user.userId);
  assert.match(inPersonPhotoId.reviewNotes, /in person/);
  assert.equal((await request("/mobile/beneficiaries/me", accessToken)).data.isVerified, true);
  assert.notEqual((await request("/mobile/beneficiaries/me/claim-pass", accessToken, {})).error.code, "IDENTITY_APPROVAL_REQUIRED");
  assert.ok((await request("/mobile/beneficiaries/me/notifications", accessToken)).data.some(notice => notice.title === "Identity approved"));

  const newBeneficiaryId = created.beneficiaryId;
  const beneficiaryPath = `/beneficiaries/${newBeneficiaryId}`;
  await t.test("burial tracking scopes referrals and issues auditable, publicly verifiable applicant copies", async tracking => {
    const { burialVerificationCode } = await import("../src/modules/burial/burialApplicant.service.js");
    const { attachRealtimeServer } = await import("../src/realtime/socket.js");
    io = attachRealtimeServer(server);
    const socket = connectSocket(origin.replace("/api/v1", "/mobile"), { transports: ["websocket"], reconnection: false, auth: { token: mobile } });
    tracking.after(() => socket.close());
    await once(socket, "realtime.ready", { signal: AbortSignal.timeout(5_000) });
    const liveStatuses = [];
    socket.on("beneficiary.updated", ({ data }) => {
      if (data.type === "BURIAL_REFERRAL_UPDATED" && data.referralId === referral.referralId) liveStatuses.push(data.status);
    });
    const push = await request("/mobile/beneficiaries/me/push-device", mobile, { token: "ExpoPushToken[fixture-burial-device]", platform: "android", language: "en" }, "PUT");
    assert.equal(push.status, 200, JSON.stringify(push.error));
    tracking.after(() => request("/mobile/beneficiaries/me/push-device", mobile, undefined, "DELETE"));
    const pushDevice = await prisma.beneficiaryMobilePushDevice.findFirstOrThrow({ where: { account: { link: { accountId: waiting.accountId } } } });
    const path = `/burial-referrals/${referral.referralId}`;
    const pdfPath = `${referralListPath}/${referral.referralId}/letter.pdf`;
    let current = referral;
    const advance = async (actor, action, fields = {}, key) => {
      const result = await request(`${path}/actions`, actor.token, { version: current.version, action, ...fields }, "POST", key);
      assert.equal(result.status, 200, JSON.stringify(result.error));
      current = result.data.referral;
    };
    const list = async () => (await request(referralListPath, mobile)).data.referrals;
    const expectUnavailable = async status => {
      const [item] = await list();
      assert.equal(item.status, status);
      assert.equal(item.letterAvailable, false);
      assert.equal((await request(pdfPath, mobile)).error.code, "LETTER_NOT_AVAILABLE");
    };
    assert.ok((await request("/mobile/beneficiaries/me", mobile)).data.serverFeatures.includes("burial_referrals"));
    assert.deepEqual((await request(referralListPath, accessToken)).data.referrals, []);
    assert.equal((await request(pdfPath, accessToken)).status, 404);
    const [draft] = await list();
    assert.deepEqual(Object.keys(draft).sort(), [
      "referralId", "status", "deceasedName", "deathDate", "relationship", "receivingOffice", "createdAt",
      "issuedAt", "closedAt", "letterReference", "letterAvailable", "intakeId",
    ].sort());
    assert.equal(draft.intakeId, burial.data.intake.intakeId);
    await expectUnavailable("DRAFT");
    await prisma.beneficiaryDocument.update({ where: { documentId: referral.attachments[0].documentId }, data: { reviewStatus: "ACCEPTED" } });
    await advance(facilitator, "submit");
    await expectUnavailable("IN_REVIEW");
    await advance(dswd, "return", { note: "Internal draft review note." });
    await expectUnavailable("NEEDS_CORRECTION");
    await advance(facilitator, "submit");
    const readyVersion = current.version;
    const readyKey = randomUUID();
    await advance(dswd, "prepare", { confirmed: true }, readyKey);
    await expectUnavailable("READY");
    const replay = await request(`${path}/actions`, dswd.token, { version: readyVersion, action: "prepare", confirmed: true }, "POST", readyKey);
    assert.equal(replay.status, 200);
    await advance(facilitator, "issue", { confirmed: true, reference: "Internal issue reference." });
    const issued = (await list())[0];
    assert.equal(issued.letterAvailable, true);
    const intake = (await request("/mobile/intakes", mobile)).data.intakes.find(item => item.intakeId === draft.intakeId);
    assert.deepEqual(intake.referral, { referralId: referral.referralId, status: "ISSUED", letterAvailable: true });
    const pdf = await fetch(origin + pdfPath, { headers: { Authorization: `Bearer ${mobile}` } });
    assert.equal(pdf.status, 200);
    assert.match(pdf.headers.get("content-type"), /^application\/pdf/);
    assert.match(pdf.headers.get("content-disposition"), /^attachment;.*BR-/);
    assert.equal(pdf.headers.get("cache-control"), "no-store");
    const pdfContents = Buffer.from(await pdf.arrayBuffer()).toString("latin1");
    assert.ok(pdfContents.startsWith("%PDF-"));
    assert.match(pdfContents, /\/Subtype \/Image/);
    assert.match(pdfContents, /\/verify\/burial\?reference=BR-.*&code=[A-Z2-7]{10}/);
    assert.ok((await request(path, facilitator.token)).data.referral.applicantLetterDownloadedAt);
    assert.equal(await prisma.auditLog.count({ where: { action: "MOBILE_BURIAL_LETTER_DOWNLOADED", recordId: referral.referralId, actorType: "BENEFICIARY" } }), 1);
    const code = burialVerificationCode(referral.referralId, current.letterHash);
    assert.match(code, /^[A-Z2-7]{10}$/);
    const verifyLetter = async (reference, suppliedCode) =>
      (await request(`/burial-referrals/verify?${new URLSearchParams({ reference, code: suppliedCode })}`)).data;
    assert.deepEqual(await verifyLetter(issued.letterReference, code), {
      valid: true, status: "Issued", issuedDate: new Date(Date.parse(issued.issuedAt) + 8 * 3_600_000).toISOString().slice(0, 10),
      receivingOffice: issued.receivingOffice, deceasedInitials: "BF",
    });
    const wrong = await verifyLetter(issued.letterReference, `${code[0] === "A" ? "B" : "A"}${code.slice(1)}`);
    assert.deepEqual(wrong, { valid: false, status: "Not valid" });
    assert.deepEqual(await verifyLetter(`BR-${randomUUID().toUpperCase()}`, code), wrong);
    await prisma.burialReferral.update({ where: { referralId: referral.referralId }, data: { letterSnapshot: { ...current.letterSnapshot, purpose: "Tampered" } } });
    const badPdf = await request(pdfPath, mobile);
    assert.equal(badPdf.status, 409);
    assert.equal(badPdf.error.code, "LETTER_INTEGRITY_FAILED");
    assert.deepEqual(await verifyLetter(issued.letterReference, code), wrong);
    await prisma.burialReferral.update({ where: { referralId: referral.referralId }, data: { letterSnapshot: current.letterSnapshot } });
    await advance(dswd, "close", { outcome: "DECLINED_BY_OFFICE", reference: "Internal response reference.", note: "Internal office response note." });
    await expectUnavailable("CLOSED");
    assert.equal((await list())[0].outcome, "DECLINED_BY_OFFICE");
    assert.equal((await verifyLetter(issued.letterReference, code)).status, "Response recorded");
    assert.deepEqual(liveStatuses, ["READY", "ISSUED", "CLOSED"]);
    const inbox = (await request("/mobile/beneficiaries/me/notifications", mobile)).data;
    const notices = inbox.filter(notice => notice.notificationType === "burial_referral");
    assert.equal(notices.length, 3);
    assert.ok(notices.every(notice => !/approved|internal/i.test(notice.message)));
    assert.equal(await prisma.beneficiaryMobilePushDelivery.count({ where: {
      deviceId: pushDevice.deviceId, notificationId: { in: notices.map(notice => notice.id) },
    } }), 3);
    await prisma.burialReferral.update({ where: { referralId: referral.referralId }, data: { responseOutcome: "APPROVED_BY_OFFICE" } });
    assert.equal((await list())[0].letterAvailable, true);
    assert.equal((await request(pdfPath, mobile)).status, 200);
  });

  await t.test("Biometric records show scoped mobile evidence and send one reminder", async () => {
    const capturedPath = `/beneficiaries/${beneficiaryId}/biometrics/mobile-face`;
    const missingPath = `${beneficiaryPath}/biometrics/mobile-face`;
    assert.equal((await request(capturedPath, outsider.token)).status, 404);
    const captured = (await request(capturedPath, facilitator.token)).data;
    assert.equal(captured.mobileLinked, true);
    assert.equal(captured.registrationSelfie.imageRetained, false);
    assert.equal(captured.registrationSelfie.previewIntakeId, null);
    assert.equal(captured.registrationSelfie.checkResult, "MATCHED");
    assert.deepEqual(captured.registrationPhotoId, {
      documentId: photoId.documentId, originalFileName: "photo-id.jpg", mimeType: "image/jpeg",
    });
    const previewPath = `/beneficiaries/${beneficiaryId}/documents/${captured.registrationPhotoId.documentId}/download`;
    assert.equal((await request(previewPath, outsider.token)).status, 404);
    assert.deepEqual((await request(previewPath, facilitator.token)).data, await image.arrayBuffer());
    assert.equal(captured.identityStatus, "APPROVED");
    assert.equal(captured.identityCheckedAt, null);
    assert.equal(captured.pickupProfile.status, "ENROLLED");
    assert.equal(captured.pickupProfile.source, "STAFF");
    assert.equal(captured.canRequestSetup, false);
    assert.equal((await request(`${capturedPath}/reminder`, facilitator.token, {})).error.code, "FACE_SETUP_ALREADY_SUBMITTED");
    const missing = (await request(missingPath, facilitator.token)).data;
    assert.equal(missing.pickupProfile.status, "NOT_ENROLLED");
    assert.equal(missing.setupReason, "STAFF_ENROLLMENT_REQUIRED");
    assert.equal(missing.canRequestSetup, false);
    assert.equal((await request(`${missingPath}/reminder`, outsider.token, {})).status, 404);
    assert.equal((await request(`${missingPath}/reminder`, facilitator.token, {})).error.code, "STAFF_ENROLLMENT_REQUIRED");
    await prisma.mobileBeneficiaryAccount.update({ where: { accountId: created.accountId }, data: { identityStatus: "REQUIRED" } });
    assert.deepEqual((await request(`${missingPath}/reminder`, facilitator.token, {})).data, { sent: true });
    assert.deepEqual((await request(`${missingPath}/reminder`, facilitator.token, {})).data, { sent: false });
    const inbox = (await request("/mobile/beneficiaries/me/notifications", accessToken)).data;
    assert.equal(inbox.filter(notice => notice.notificationType === "face_setup").length, 1);
    await prisma.mobileBeneficiaryAccount.update({ where: { accountId: created.accountId }, data: { identityStatus: "APPROVED" } });
  });
  assert.equal((await request(beneficiaryPath, admin.token)).data.beneficiary.registrationProgram.application.status, "MISSING_REQUIRED_DOCUMENTS");
  assert.equal((await request(applicationPath, accessToken, { programId })).status, 200);
  assert.equal(await prisma.biometricConsent.count({ where: { beneficiaryId: newBeneficiaryId } }), 0);
  // An account linked in person before identities were approved at linking still shows the ID-and-selfie review.
  // The catch-up script finds it; a dry run changes nothing, so the post-link review below still applies.
  await prisma.mobileBeneficiaryAccount.update({ where: { accountId: created.accountId }, data: { identityStatus: "REQUIRED", identityDocumentId: null } });
  await prisma.beneficiaryDocument.update({ where: { documentId: created.identityDocumentId }, data: { reviewStatus: "SUBMITTED", reviewedById: null, reviewedAt: null, reviewNotes: null } });
  await prisma.notification.deleteMany({ where: { beneficiaryId: newBeneficiaryId, notificationType: "IDENTITY_APPROVED" } });
  const { approveLinkedIdentities } = await import("../scripts/approve-linked-identities.js");
  const dryRun = await approveLinkedIdentities();
  assert.deepEqual(dryRun.approved.find(item => item.accountId === created.accountId), { accountId: created.accountId, from: "REQUIRED", check: "IN_PERSON" });
  assert.equal((await prisma.mobileBeneficiaryAccount.findUniqueOrThrow({ where: { accountId: created.accountId } })).identityStatus, "REQUIRED");
  const manualPhotoId = await prisma.beneficiaryDocument.findFirstOrThrow({ where: { beneficiaryId: newBeneficiaryId, documentType: "VALID_ID" } });
  assert.equal(manualPhotoId.reviewStatus, "SUBMITTED");
  const manualConsent = await prisma.biometricConsent.create({ data: {
    beneficiaryId: newBeneficiaryId, recordedById: admin.user.userId, consentVersion: "v1.0", consentGiven: true,
    consentedAt: new Date(), retentionUntil: new Date(Date.now() + 3_600_000),
  } });
  const identityCapture = new FormData();
  identityCapture.append("documentId", manualPhotoId.documentId);
  identityCapture.append("consentId", manualConsent.consentId);
  identityCapture.append("consentVersion", "id-selfie-v1");
  identityCapture.append("faceCapture", image, "selfie.jpg");
  const mobileIdentityPath = "/mobile/beneficiaries/me/identity";
  const pushToken = "ExpoPushToken[fixture-identity-device]";
  assert.equal((await request("/mobile/beneficiaries/me/push-device", accessToken, { token: pushToken, platform: "android", language: "bs" }, "PUT")).status, 200);
  unreadablePortrait = true;
  const unreadableIdentity = await request(mobileIdentityPath, accessToken, identityCapture);
  unreadablePortrait = false;
  assert.equal(unreadableIdentity.data?.identityStatus, "CORRECTION");
  assert.equal(unreadableIdentity.data?.reason, "ID_PORTRAIT_UNREADABLE");
  // A live selfie that matches the photo ID verifies a linked account at once, with no Admin review.
  const identity = await request(mobileIdentityPath, accessToken, identityCapture);
  assert.equal(identity.data?.identityStatus, "APPROVED", JSON.stringify(identity.error ?? identity.data));
  assert.equal(identity.data.identityNote, null);
  assert.deepEqual(antiSpoofChecks.slice(-2), [null, "true"]);
  const selfieVerifiedId = await prisma.beneficiaryDocument.findUniqueOrThrow({ where: { documentId: manualPhotoId.documentId } });
  assert.equal(selfieVerifiedId.reviewStatus, "ACCEPTED");
  assert.match(selfieVerifiedId.reviewNotes, /live selfie matched/);
  const selfieVerified = await prisma.mobileBeneficiaryAccount.findUniqueOrThrow({ where: { accountId: created.accountId } });
  assert.equal(selfieVerified.identityDocumentId, manualPhotoId.documentId);
  assert.equal(selfieVerified.identityConsentId, manualConsent.consentId);
  const compared = await prisma.auditLog.findFirstOrThrow({ where: { action: "MOBILE_IDENTITY_COMPARED", recordId: created.accountId }, orderBy: { createdAt: "desc" } });
  assert.equal(compared.details.identityStatus, "APPROVED");
  assert.equal(compared.details.identityAutoApproved, true);
  assert.equal((await request("/mobile/beneficiaries/me", accessToken)).data.isVerified, true);
  assert.equal((await request(mobileIdentityPath, accessToken, identityCapture)).error?.code, "IDENTITY_REVIEW_CHANGED");
  const identityQueue = "/mobile-account-requests?status=LINKED&identity=MATCHED";
  assert.equal((await request(identityQueue, admin.token)).data.accounts.some(account => account.accountId === created.accountId), false);

  // An account already waiting at MATCHED from before this change can still be reviewed by the Admin.
  await prisma.mobileBeneficiaryAccount.update({ where: { accountId: created.accountId }, data: { identityStatus: "MATCHED" } });
  await prisma.beneficiaryDocument.update({ where: { documentId: manualPhotoId.documentId }, data: { reviewStatus: "SUBMITTED", reviewedAt: null, reviewNotes: null } });
  assert.equal((await request(identityQueue, outsider.token)).data.accounts.length, 0);
  assert.equal((await request(identityQueue, facilitator.token)).data.accounts[0].accountId, newAccount.accountId);
  const accountPath = newAccountPath;
  const identityReview = (await request(accountPath, admin.token)).data.account;
  assert.equal(identityReview.identityEvidence.document.documentId, manualPhotoId.documentId);
  assert.equal(identityReview.identityEvidence.document.reviewStatus, "SUBMITTED");
  assert.equal(identityReview.identityEvidence.canApprove, false);
  const identityDecision = `${accountPath}/identity`;
  const approve = { decision: "APPROVE", revision: identityReview.revision, note: "Reviewed the verified portrait and supporting ID." };
  assert.equal((await request(identityDecision, facilitator.token, approve)).status, 403);
  assert.equal((await request(identityDecision, admin.token, approve)).error.code, "ID_REVIEW_REQUIRED");
  const sendBack = { ...approve, decision: "RETURN", note: "Please retake your selfie for the identity review." };
  assert.equal((await request(identityDecision, admin.token, sendBack)).data?.identityStatus, "CORRECTION");
  assert.equal((await request(identityDecision, admin.token, sendBack)).error?.code, "IDENTITY_REVIEW_CHANGED");
  // The retaken selfie matches, so it is verified at once again.
  assert.equal((await request(mobileIdentityPath, accessToken, identityCapture)).data?.identityStatus, "APPROVED");
  const afterRetake = (await request(accountPath, admin.token)).data.account;
  assert.equal((await request(identityDecision, admin.token, { ...approve, revision: afterRetake.revision })).error?.code, "IDENTITY_REVIEW_CHANGED");
  assert.equal((await request(identityQueue, admin.token)).data.accounts.length, 0);
  const identityTitles = ["Identity approved", "Identity check returned"];
  const inbox = (await request("/mobile/beneficiaries/me/notifications", accessToken)).data;
  const identityNotices = inbox.filter(notice => identityTitles.includes(notice.title));
  assert.deepEqual(identityNotices.map(notice => notice.title).sort(), ["Identity approved", "Identity approved", "Identity check returned"]);
  assert.ok(identityNotices.every(notice => notice.notificationType === "account" && notice.titleBs && notice.messageBs));
  const { dispatchMobilePushes } = await import("../src/modules/mobile/mobilePush.dispatcher.js");
  const deliveries = await dispatchMobilePushes({ sender: async messages => {
    assert.deepEqual(messages.map(message => message.data.notificationId).sort(), identityNotices.map(notice => notice.id).sort());
    assert.ok(messages.every(message => message.to === pushToken && message.body.includes("bag-ong update sa imong account")));
    return messages.map((_, index) => ({ ok: true, ticketId: `fixture-identity-${index}` }));
  } });
  assert.equal(deliveries.sent, 3);

  const matchedPerson = { ...person, firstName: "Lina", lastName: "Matched Applicant" };
  const matchedNumber = "+639170000043";
  const matchedSignup = await request("/mobile/auth/register", null, { ...matchedPerson, contactNumber: matchedNumber });
  const matchedLogin = await request("/mobile/auth/otp/verify", null, {
    contactNumber: matchedNumber, purpose: "register", code: matchedSignup.data.developmentOtp,
  });
  const matchedToken = matchedLogin.data.accessToken;
  const matchedIntake = (await submit({ ...intakeInput, details: matchedPerson,
    pickupFace: { ...pickupFace, consentGiven: false }, documents: [{ documentType: "PWD_ID" }, { documentType: "VALID_ID" }] }, matchedToken)).data.intake;
  const matchedAccountPath = `/mobile-account-requests/${matchedIntake.intakeId}`;
  const matchedAccount = (await request(matchedAccountPath, facilitator.token)).data.account;
  const faceReview = await request(`/mobile-account-requests/intakes/${matchedIntake.intakeId}/face-check`,
    facilitator.token, { revision: matchedIntake.revision });
  assert.equal(faceReview.data?.result, "MATCHED", JSON.stringify(faceReview.error));
  const registered = await request(`${matchedAccountPath}/decision`, facilitator.token, { ...staffVerification,
    decision: "REGISTER_AND_LINK", beneficiary: { ...matchedPerson, contactNumber: "0919 000 0043" },
    revision: matchedAccount.revision, intakeRevision: faceReview.data.revision });
  assert.equal(registered.status, 200, JSON.stringify(registered.error));
  const matchedId = registered.data.account.beneficiaryId;
  const staffContactAudit = await prisma.auditLog.findFirstOrThrow({ where: { action: "MOBILE_ACCOUNT_LINKED", recordId: matchedAccount.accountId } });
  assert.equal(staffContactAudit.details.contactSource, "STAFF_EDIT");
  assert.equal(staffContactAudit.details.contactNumber, "+639190000043");
  assert.equal(staffContactAudit.details.verifiedMobileNumber, matchedNumber);
  assert.equal((await prisma.beneficiary.findUniqueOrThrow({ where: { beneficiaryId: matchedId } })).contactNumber, "+639190000043");
  assert.equal((await request("/mobile/beneficiaries/me", matchedToken)).data.identityStatus, "APPROVED");
  assert.equal(await prisma.biometricConsent.count({ where: { beneficiaryId: matchedId } }), 0);
  assert.equal(await prisma.biometricData.count({ where: { beneficiaryId: matchedId } }), 0);
  const matchedPhoto = await prisma.beneficiaryDocument.findFirstOrThrow({ where: { beneficiaryId: matchedId, documentType: "PWD_ID" } });
  assert.equal(matchedPhoto.reviewStatus, "ACCEPTED");
  assert.equal(matchedPhoto.reviewedById, facilitator.user.userId);
  const supplementaryDocument = await prisma.beneficiaryDocument.findFirstOrThrow({ where: { beneficiaryId: matchedId, documentType: "VALID_ID" } });
  assert.equal(supplementaryDocument.reviewStatus, "SUBMITTED");
  await t.test("optional pickup face setup reuses the matched registration capture and preserves duplicate review and expiry", async () => {
    captureEmbedding = Array(512).fill(0);
    captureEmbedding[2] = 1;
    try {
      for (const [index, expected] of ["ENROLLED", "PENDING_DUPLICATE_REVIEW", null].entries()) {
        const applicant = { ...person, firstName: ["Tala", "Mira", "Alon"][index], lastName: "Pickup Fixture" };
        const phone = "+63917000005" + index;
        const signup = await request("/mobile/auth/register", null, { ...applicant, contactNumber: phone });
        const login = await request("/mobile/auth/otp/verify", null, {
          contactNumber: phone, purpose: "register", code: signup.data.developmentOtp,
        });
        const token = login.data.accessToken;
        const submission = await submit({ ...intakeInput, details: applicant, pickupFace }, token);
        assert.equal(submission.status, 200, JSON.stringify(submission.error));
        const intake = submission.data.intake;
        const accountPath = "/mobile-account-requests/" + intake.intakeId;
        const account = (await request(accountPath, facilitator.token)).data.account;
        const face = await request("/mobile-account-requests/intakes/" + intake.intakeId + "/face-check", facilitator.token, { revision: intake.revision });
        assert.equal(face.data?.result, "MATCHED", JSON.stringify(face.error));
        assert.equal(await prisma.biometricData.count({ where: { beneficiary: { firstName: applicant.firstName, lastName: applicant.lastName } } }), 0);
        if (!expected) await prisma.mobileIntake.update({ where: { intakeId: intake.intakeId }, data: { selfieExpiresAt: new Date(Date.now() - 1_000) } });
        const checksBeforeLink = antiSpoofChecks.length;
        const result = await request(accountPath + "/decision", facilitator.token, { ...staffVerification, beneficiary: applicant,
          decision: "REGISTER_AND_LINK", revision: account.revision, intakeRevision: face.data.revision });
        assert.equal(result.status, 200, JSON.stringify(result.error));
        assert.equal(antiSpoofChecks.length, checksBeforeLink);
        const id = result.data.account.beneficiaryId;
        const savedIntake = await prisma.mobileIntake.findUniqueOrThrow({ where: { intakeId: intake.intakeId } });
        assert.equal(savedIntake.selfie, null);
        assert.equal(savedIntake.selfieExpiresAt, null);
        assert.equal((await request("/mobile/beneficiaries/me", token)).data.isVerified, true);
        const web = (await request("/beneficiaries/" + id + "/biometrics/mobile-face", facilitator.token)).data.pickupProfile;
        const phoneProfile = (await request("/mobile/beneficiaries/me/biometrics", token)).data.profile;
        assert.equal(web.status, expected ?? "NOT_ENROLLED");
        assert.equal(phoneProfile?.status ?? null, expected?.toLowerCase() ?? null);
        const consent = await prisma.biometricConsent.findFirst({ where: { beneficiaryId: id } });
        if (!expected) {
          assert.equal(consent, null);
          continue;
        }
        assert.equal(web.source, "REGISTRATION");
        assert.equal(phoneProfile.selfEnrolled, true);
        const staffStatus = (await request("/beneficiaries/" + id + "/biometrics/status", facilitator.token)).data.biometricProfile;
        assert.equal(staffStatus.biometricId, phoneProfile.id);
        assert.equal(staffStatus.biometricStatus, expected);
        assert.equal(Object.hasOwn(staffStatus, "faceEmbedding"), false);
        assert.equal(phoneProfile.consentId, consent.consentId);
        assert.equal(consent.recordedByBeneficiaryId, id);
        assert.equal(consent.consentGiven, true);
        assert.equal(consent.consentedAt.toISOString(), intake.submittedAt);
        assert.equal(await prisma.biometricDuplicateCase.count({ where: { candidateBeneficiaryId: id } }), index);
      }
    } finally {
      captureEmbedding = embedding;
    }
  });
  {
    // A face-matched account linked before identities were approved at linking, whose later selfie failed:
    // the catch-up script approves it from the link evidence, once.
    const matchedLink = await prisma.mobileBeneficiaryAccount.findFirstOrThrow({ where: { beneficiaryId: matchedId } });
    await prisma.mobileBeneficiaryAccount.update({ where: { accountId: matchedLink.accountId }, data: { identityStatus: "CORRECTION",
      identityDocumentId: null, identityNote: "The selfie did not match a live face and the ID portrait. Retake the selfie or contact staff." } });
    await prisma.beneficiaryDocument.update({ where: { documentId: matchedPhoto.documentId }, data: { reviewStatus: "SUBMITTED", reviewedById: null, reviewedAt: null, reviewNotes: null } });
    const { approveLinkedIdentities } = await import("../scripts/approve-linked-identities.js");
    const applied = await approveLinkedIdentities({ apply: true });
    assert.deepEqual(applied.approved.find(item => item.accountId === matchedLink.accountId), { accountId: matchedLink.accountId, from: "CORRECTION", check: "FACE_MATCHED" });
    const caughtUp = await prisma.mobileBeneficiaryAccount.findUniqueOrThrow({ where: { accountId: matchedLink.accountId } });
    assert.equal(caughtUp.identityStatus, "APPROVED");
    assert.equal(caughtUp.identityNote, null);
    assert.equal(caughtUp.identityDocumentId, matchedPhoto.documentId);
    assert.equal(caughtUp.revision, matchedLink.revision + 1);
    assert.equal((await prisma.beneficiaryDocument.findUniqueOrThrow({ where: { documentId: matchedPhoto.documentId } })).reviewStatus, "ACCEPTED");
    assert.equal(await prisma.auditLog.count({ where: { action: "MOBILE_IDENTITY_APPROVED_FROM_LINK", recordId: matchedLink.accountId } }), 1);
    assert.equal((await request("/mobile/beneficiaries/me", matchedToken)).data.isVerified, true);
    const again = await approveLinkedIdentities({ apply: true });
    assert.equal([...again.approved, ...again.skipped].some(item => item.accountId === matchedLink.accountId), false);
  }
  await t.test("mobile face enrollment separates ID matching from pickup verification and exposes the retry lock to scoped staff", async faceTest => {
    const bios = "/mobile/beneficiaries/me/biometrics";
    const staffBios = `/beneficiaries/${matchedId}/biometrics`;
    const getReview = async () => (await request(staffBios + "/mobile-face", facilitator.token)).data;
    const consent = await prisma.biometricConsent.create({ data: {
      beneficiaryId: matchedId, recordedByBeneficiaryId: matchedId, consentVersion: "v1.0", consentGiven: true,
      consentedAt: new Date(), retentionUntil: new Date(Date.now() + 3_600_000),
    } });
    const capture = (consentId = consent.consentId) => {
      const form = new FormData();
      form.append("consentId", consentId);
      form.append("faceCapture", image, "live-face.jpg");
      return form;
    };
    const vector = (similarity, dimension = 8) => Array.from({ length: 512 }, (_, index) =>
      index === 7 ? similarity : index === dimension ? Math.sqrt(1 - similarity ** 2) : 0);
    const enroll = () => request(bios + "/enroll", matchedToken, capture());
    const replace = () => request(bios + "/re-enroll", matchedToken, capture());
    try {
      assert.equal((await request(bios, matchedToken)).data.selfEnrollment.available, true);
      portraitEmbedding = vector(1);
      captureEmbedding = vector(0);
      const mismatch = await enroll();
      assert.equal(mismatch.error?.code, "FACE_ID_MISMATCH");
      assert.deepEqual(mismatch.error.details, { band: "LOW" });
      captureEmbedding = vector(0.32);
      assert.deepEqual((await enroll()).error?.details, { band: "NEAR" });
      liveCapture = false;
      assert.equal((await enroll()).error?.code, "BIOMETRIC_LIVENESS_FAILED");
      liveCapture = true;
      captureEmbedding = vector(0.4);
      const checksBefore = antiSpoofChecks.length;
      const saved = await enroll();
      assert.equal(saved.status, 201, JSON.stringify(saved.error));
      assert.deepEqual(antiSpoofChecks.slice(checksBefore), ["true", null]);
      assert.equal((await getReview()).pickupProfile.source, "MOBILE");

      // The original ID's similarity of .40 passes enrollment, while .40 against an enrolled profile fails.
      captureEmbedding = vector(1);
      assert.equal((await replace()).error?.code, "FACE_PROFILE_MISMATCH");
      assert.equal((await replace()).error?.code, "FACE_PROFILE_MISMATCH");
      const locked = await getReview();
      assert.equal(locked.failedAttempts24h, 5);
      assert.equal(locked.attemptsLocked, true);
      assert.equal(locked.setupReason, "STAFF_ENROLLMENT_REQUIRED");
      assert.equal(locked.lastMobileAttempt.result, "FAILED");
      assert.equal(locked.lastMobileAttempt.reason, "FACE_PROFILE_MISMATCH");
      assert.equal((await request(staffBios + "/mobile-face", outsider.token)).status, 404);
      assert.deepEqual((await request(bios, matchedToken)).data.selfEnrollment, { available: false, reason: "STAFF_ENROLLMENT_REQUIRED" });
      const beforeBlockedAttempt = antiSpoofChecks.length;
      assert.equal((await replace()).error?.code, "STAFF_ENROLLMENT_REQUIRED");
      assert.equal(antiSpoofChecks.length, beforeBlockedAttempt);

      captureEmbedding = vector(0, 18);
      const phoneSocket = connectSocket(origin.replace("/api/v1", "/mobile"), { transports: ["websocket"], reconnection: false, auth: { token: matchedToken } });
      faceTest.after(() => phoneSocket.close());
      await once(phoneSocket, "realtime.ready", { signal: AbortSignal.timeout(5_000) });
      const refreshed = once(phoneSocket, "beneficiary.updated", { signal: AbortSignal.timeout(5_000) });
      const office = await request(staffBios + "/re-enroll", facilitator.token, capture());
      assert.equal(office.status, 200, JSON.stringify(office.error));
      assert.equal((await refreshed)[0].data.type, "MOBILE_ACCOUNT_UPDATED");
      const reset = await getReview();
      assert.equal(reset.attemptsLocked, false);
      assert.equal(reset.failedAttempts24h, 5);
      assert.equal(reset.pickupProfile.source, "STAFF");
      const phoneProfile = (await request(bios, matchedToken)).data.profile;
      assert.equal(phoneProfile.id, office.data.biometricProfile.biometricId);
      assert.equal(phoneProfile.selfEnrolled, false);
      const savedAgain = await replace();
      assert.equal(savedAgain.status, 200, JSON.stringify(savedAgain.error));

      unreadablePortrait = true;
      const unreadable = await request(bios + "/enroll", accessToken, capture(manualConsent.consentId));
      assert.equal(unreadable.error?.code, "ID_PORTRAIT_UNREADABLE");
      const unreadableReview = (await request(`${beneficiaryPath}/biometrics/mobile-face`, facilitator.token)).data;
      assert.equal(unreadableReview.lastMobileAttempt.reason, "ID_PORTRAIT_UNREADABLE");
      assert.equal(unreadableReview.setupReason, "STAFF_ENROLLMENT_REQUIRED");
      assert.equal(unreadableReview.pickupProfile.status, "NOT_ENROLLED");
      assert.equal((await request(bios, accessToken)).data.profile, null);

      const enrollAtOffice = staffToken => request(`${beneficiaryPath}/biometrics/enroll`, staffToken, capture(manualConsent.consentId));
      assert.equal((await enrollAtOffice(outsider.token)).status, 404);
      assert.equal((await enrollAtOffice(admin.token)).status, 403);
      liveCapture = false;
      assert.equal((await enrollAtOffice(facilitator.token)).error?.code, "BIOMETRIC_LIVENESS_FAILED");
      liveCapture = true;
      captureEmbedding = vector(0, 27);
      const firstOfficeEnrollment = await enrollAtOffice(facilitator.token);
      assert.equal(firstOfficeEnrollment.status, 201, JSON.stringify(firstOfficeEnrollment.error));
      assert.equal(firstOfficeEnrollment.data.duplicateReview.required, false);
      const [officeReview, mobileReview] = await Promise.all([
        request(`${beneficiaryPath}/biometrics/mobile-face`, facilitator.token),
        request(bios, accessToken),
      ]);
      assert.equal(officeReview.data.setupReason, null);
      assert.equal(officeReview.data.pickupProfile.status, "ENROLLED");
      assert.equal(officeReview.data.pickupProfile.source, "STAFF");
      assert.equal(mobileReview.data.profile.status, "enrolled");
      assert.equal(mobileReview.data.profile.id, firstOfficeEnrollment.data.biometricProfile.biometricId);
      assert.equal(mobileReview.data.profile.selfEnrolled, false);
    } finally {
      captureEmbedding = embedding;
      portraitEmbedding = undefined;
      unreadablePortrait = false;
      liveCapture = true;
    }
  });
  await t.test("Admin creates and edits a walk-in burial draft, attaches mobile evidence, and submits it to DSWD", async () => {
    const path = "/burial-referrals";
    const subject = { deceasedName: "Second synthetic burial subject", deathDate: "2025-01-10", relationship: "Relative", purpose: "Synthetic walk-in request" };
    const { decision: _decision, revision: _revision, office } = mobileDraft;
    const draft = { ...subject, ...office, beneficiaryId: matchedId, attachments: [] };
    assert.equal((await request(path, dswd.token, draft)).status, 403);
    assert.equal((await request(path, outsider.token, draft)).status, 404);
    const created = await request(path, admin.token, draft);
    assert.equal(created.status, 201, JSON.stringify(created.error));
    assert.equal(created.data.referral.status, "DRAFT");
    const referralId = created.data.referral.referralId;
    const detailsPath = `${path}/${referralId}`;
    const edited = await request(detailsPath, admin.token, { ...subject, ...office, purpose: "Updated synthetic walk-in request",
      attachments: [], version: created.data.referral.version }, "PATCH");
    assert.equal(edited.status, 200, JSON.stringify(edited.error));
    const differentDate = await request(path, facilitator.token, { ...draft, deathDate: "2025-01-11" });
    const differentPerson = await request(path, facilitator.token, { ...draft, deceasedName: "Another synthetic burial subject" });
    assert.equal(differentDate.status, 201);
    assert.equal(differentPerson.status, 201);
    const choices = await request(path + "/office-options", facilitator.token);
    assert.equal(choices.status, 200, JSON.stringify(choices.error));
    assert.deepEqual(choices.data.offices, [{ receivingOffice: office.receivingOffice, receivingAddress: office.receivingAddress }]);
    assert.deepEqual(choices.data.locations.map(place => place.barangayName), ["Inside", "Outside"]);
    assert.deepEqual((await request(path + "/office-options", outsider.token)).data.offices, []);
    assert.equal((await request(path + "/office-options", dswd.token)).status, 403);
    const matchingPath = path + "?" + new URLSearchParams({ beneficiaryId: matchedId, deceasedName: subject.deceasedName.toUpperCase(),
      deathDate: subject.deathDate, editableOnly: true });
    const matching = await request(matchingPath, facilitator.token);
    assert.deepEqual(matching.data.referrals.map(item => item.referralId), [referralId]);
    assert.equal(matching.data.referrals[0].version, edited.data.referral.version);
    assert.deepEqual((await request(matchingPath, outsider.token)).data.referrals, []);
    const mobile = await submit({ kind: "BURIAL", intakeId: randomUUID(), details: subject,
      documents: [{ documentType: "OTHER", documentName: "Fixture death certificate" }] }, matchedToken);
    assert.equal(mobile.status, 200);
    const intakePath = `/mobile-account-requests/intakes/${mobile.data.intake.intakeId}`;
    assert.deepEqual((await request(intakePath, facilitator.token)).data.intake.applicantBarangay, { barangayName: "Inside", city: "Fixture city" });
    const attach = await request(`/mobile-account-requests/intakes/${mobile.data.intake.intakeId}/burial-review`, admin.token, {
      decision: "ATTACH", referralId, revision: mobile.data.intake.revision, referralVersion: edited.data.referral.version,
    });
    assert.equal(attach.data?.referralId, referralId, JSON.stringify(attach.error));
    const submitted = await request(`${detailsPath}/actions`, admin.token, { action: "submit", version: edited.data.referral.version + 1 });
    assert.equal(submitted.data?.referral.status, "IN_REVIEW", JSON.stringify(submitted.error));
    assert.equal(submitted.data?.referral.attachments.length, 1);
    assert.deepEqual((await request(matchingPath, admin.token)).data.referrals, []);
    assert.equal((await request(`${detailsPath}/actions`, admin.token, { action: "prepare", version: submitted.data.referral.version, confirmed: true })).status, 403);
    const mobileTracking = (await request(referralListPath, matchedToken)).data.referrals;
    assert.ok(mobileTracking.some(item => item.referralId === referralId && item.status === "IN_REVIEW"));
  });
  const matchedEnrollment = await prisma.enrollment.update({
    where: { beneficiaryId_programId: { beneficiaryId: matchedId, programId } },
    data: { status: "APPROVED", reviewedAt: new Date(), reviewedById: admin.user.userId },
  });
  const qrDate = new Date(Date.now() + 60_000);
  const qrEvent = await prisma.distribution.create({ data: {
    programId, barangayId, createdById: admin.user.userId, title: "Fixture QR-only pickup", distributionDate: qrDate,
    startTime: new Date("1970-01-01T08:00Z"), endTime: new Date("1970-01-01T09:00Z"), slotDurationMinutes: 60,
    location: "Fixture hall", status: "OPEN", verificationRequirement: "QR",
  } });
  const qrSlot = await prisma.distributionSlot.create({ data: {
    distributionId: qrEvent.distributionId, sessionId: randomUUID(), sessionLabel: "Fixture", location: "Fixture hall",
    slotStart: qrDate, slotEnd: new Date(+qrDate + 3_600_000), capacity: 1, slotStatus: "FULL",
  } });
  await prisma.distributionAllocation.create({ data: {
    distributionId: qrEvent.distributionId, beneficiaryId: matchedId, enrollmentId: matchedEnrollment.enrollmentId,
    amount: 1000, allocationStatus: "ALLOCATED", allocatedById: admin.user.userId, allocatedAt: new Date(),
  } });
  await prisma.schedule.create({ data: { distributionId: qrEvent.distributionId, beneficiaryId: matchedId, slotId: qrSlot.slotId, queueNumber: 1 } });
  const claimPass = await request(`/mobile/beneficiaries/me/claim-pass?distributionId=${qrEvent.distributionId}`, matchedToken, {});
  assert.equal(claimPass.status, 200, JSON.stringify(claimPass.error));
  assert.match(claimPass.data.claimCode, /^gya1_/);

  await t.test("profile changes preserve the official record until scoped staff approve a current request", async review => {
    const queue = "/mobile-account-requests/profile-changes";
    const summary = "/mobile-account-requests/summary";
    const profile = "/mobile/beneficiaries/me";
    const getOfficial = () => prisma.beneficiary.findUniqueOrThrow({ where: { beneficiaryId: matchedId } });
    const input = (changes, documents = []) => ({ kind: "PROFILE_CHANGE", intakeId: randomUUID(),
      details: { changes, reason: "Correct the synthetic official record." }, documents });
    const send = body => submit(body, matchedToken);
    const inspect = (body, token = facilitator.token) => request(`${queue}/${body.intakeId}`, token);
    const decide = (body, token, data) => request(`${queue}/${body.intakeId}/decision`, token, data);
    const official = await getOfficial();
    assert.ok((await request(profile, matchedToken)).data.serverFeatures.includes("profile_change_requests"));
    assert.equal((await send(input({ address: official.address }))).error.code, "PROFILE_CHANGE_UNCHANGED");
    assert.equal((await send(input({ firstName: "New first name" }))).error.code, "PROFILE_CHANGE_EVIDENCE_REQUIRED");
    assert.equal((await send(input({ barangayId: barangays[1].barangayId }))).error.code, "PROFILE_CHANGE_RESIDENCY_REQUIRED");

    const candidates = [input({ address: "New address within the same barangay" }), input({ address: "Another proposed address" })];
    const submissions = await Promise.all(candidates.map(send));
    const winner = submissions.findIndex(result => result.status === 200);
    assert.notEqual(winner, -1);
    const local = candidates[winner];
    const sent = submissions[winner];
    assert.equal(submissions[1 - winner].error.code, "PROFILE_CHANGE_PENDING");
    assert.equal(sent.status, 200, JSON.stringify(sent.error));
    assert.equal(sent.data.intake.details.current.address, official.address);
    assert.equal((await send(local)).data.intake.revision, 1);
    assert.equal((await send(input({ address: "Another address" }))).error.code, "PROFILE_CHANGE_PENDING");
    assert.equal((await request(summary, facilitator.token)).data.profileChangePendingCount, 1);
    assert.equal((await request(summary, outsider.token)).data.profileChangePendingCount, 0);
    assert.equal((await request(queue, facilitator.token)).data.intakes[0].intakeId, local.intakeId);
    assert.equal((await request(queue, dswd.token)).status, 403);
    assert.equal((await inspect(local, outsider.token)).status, 404);
    assert.equal((await inspect(local)).data.intake.review.canApprove, true);
    assert.equal((await decide(local, facilitator.token, { decision: "APPROVE", revision: 3 })).status, 409);
    assert.equal((await decide(local, facilitator.token, { decision: "RETURN", revision: 1, note: "Please check the address.", targets: ["birthDate"] })).status, 400);
    const socket = connectSocket(origin.replace("/api/v1", "/mobile"), { transports: ["websocket"], reconnection: false, auth: { token: matchedToken } });
    review.after(() => socket.close());
    await once(socket, "realtime.ready", { signal: AbortSignal.timeout(5_000) });
    const refreshed = once(socket, "beneficiary.updated", { signal: AbortSignal.timeout(5_000) });
    assert.equal((await decide(local, facilitator.token, { decision: "RETURN", revision: 1, note: "Please check the address.", targets: ["address"] })).data.status, "CORRECTION");
    assert.equal((await refreshed)[0].data.type, "MOBILE_ACCOUNT_UPDATED");
    assert.equal((await getOfficial()).address, official.address);
    assert.equal((await send(input({ address: "Another address" }))).error.code, "PROFILE_CHANGE_PENDING");
    assert.equal((await send({ ...local, revision: 2 })).data.intake.revision, 3);
    assert.equal((await decide(local, facilitator.token, { decision: "REJECT", revision: 3, note: "Declined after checking the address." })).data.status, "REJECTED");
    assert.equal((await getOfficial()).address, official.address);

    const documents = [{ documentType: "BIRTH_CERTIFICATE" }, { documentType: "PROOF_OF_RESIDENCY" }];
    const move = input({ firstName: "Updated fixture name", birthDate: "1989-02-28", barangayId: barangays[1].barangayId }, documents);
    const duplicate = await prisma.beneficiary.create({ data: { ...person, lastName: official.lastName, firstName: move.details.changes.firstName,
      birthDate: new Date(move.details.changes.birthDate), barangayId: barangays[1].barangayId } });
    const staged = await send(move);
    assert.equal(staged.status, 200, JSON.stringify(staged.error));
    const [file] = staged.data.intake.files;
    const evidence = `/mobile-account-requests/intakes/${move.intakeId}/documents/${file.fileId}`;
    assert.equal((await request(evidence, facilitator.token)).status, 200);
    assert.equal((await request(evidence, outsider.token)).status, 404);
    const adminReview = await inspect(move, admin.token);
    assert.equal(adminReview.data.intake.review.openPickups, 1);
    assert.equal(adminReview.data.intake.barangays.length, 2);
    const approve = { decision: "APPROVE", revision: 1 };
    assert.equal((await decide(move, facilitator.token, approve)).error.code, "PROFILE_CHANGE_ADMIN_REQUIRED");
    assert.equal((await decide(move, admin.token, approve)).error.code, "PROFILE_CHANGE_OPEN_PICKUPS");
    const acknowledged = { ...approve, acknowledgeOpenPickups: true };
    assert.equal((await decide(move, admin.token, acknowledged)).error.code, "POSSIBLE_DUPLICATE_BENEFICIARY");
    assert.equal((await getOfficial()).firstName, official.firstName);
    await prisma.beneficiary.delete({ where: { beneficiaryId: duplicate.beneficiaryId } });
    const approved = await decide(move, admin.token, acknowledged);
    assert.equal(approved.data?.status, "COMPLETED", JSON.stringify(approved.error));
    const updated = await getOfficial();
    assert.equal(updated.firstName, move.details.changes.firstName);
    assert.equal(updated.birthDate.toISOString().slice(0, 10), move.details.changes.birthDate);
    assert.equal(updated.barangayId, barangays[1].barangayId);
    assert.equal((await inspect(move)).status, 404);
    assert.equal((await inspect(move, outsider.token)).status, 200);
    assert.equal(await prisma.beneficiaryDocument.count({ where: { beneficiaryId: matchedId, documentType: "PROOF_OF_RESIDENCY" } }), 1);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: "BENEFICIARY_PROFILE_CHANGE_APPROVED", recordId: matchedId } });
    assert.equal(audit.details.before.firstName, official.firstName);
    assert.equal(audit.details.after.firstName, updated.firstName);
    const last = (await request(`/beneficiaries/${matchedId}`, admin.token)).data.beneficiary.lastProfileChange;
    assert.equal(last.intakeId, move.intakeId);
    assert.equal(last.approvedAt, audit.createdAt.toISOString());
    const cooldown = await send(input({ address: "Try another profile update" }));
    assert.equal(cooldown.error.code, "PROFILE_CHANGE_COOLDOWN");
    assert.equal(Date.parse(cooldown.error.details.nextAllowedAt), +audit.createdAt + 30 * 86_400_000);
    const history = (await request("/mobile/intakes", matchedToken)).data.intakes;
    assert.ok(history.some(item => item.intakeId === move.intakeId && item.status === "COMPLETED"));
    assert.equal((await request(summary, admin.token)).data.profileChangePendingCount, 0);
    const notices = await prisma.notification.findMany({ where: { beneficiaryId: matchedId, notificationType: { startsWith: "PROFILE_CHANGE_" } } });
    assert.deepEqual(notices.map(item => item.notificationType).sort(), ["PROFILE_CHANGE_APPROVED", "PROFILE_CHANGE_REJECTED", "PROFILE_CHANGE_RETURNED"]);
    assert.ok(notices.every(item => item.message && item.messageBs));
    assert.ok(await prisma.staffNotification.findFirst({ where: { userId: facilitator.user.userId, targetPath: `/beneficiaries?view=profile-changes&profileRequest=${move.intakeId}` } }));
  });

  await prisma.enrollment.update({ where: { beneficiaryId_programId: { beneficiaryId: newBeneficiaryId, programId } },
    data: { status: "APPROVED", reviewedAt: new Date(), reviewedById: admin.user.userId } });
  const { distributionId } = await prisma.distribution.create({ data: { programId, barangayId, createdById: admin.user.userId,
    title: "Fixture pickup", distributionDate: new Date(), startTime: new Date("1970-01-01T08:00Z"), endTime: new Date("1970-01-01T09:00Z"),
    location: "Fixture hall", slotDurationMinutes: 60, status: "OPEN" } });
  const { qrTokenId } = await prisma.qrToken.create({ data: { beneficiaryId: newBeneficiaryId, distributionId,
    tokenHash: "fixture-archive-pass", expiresAt: new Date(Date.now() + 60_000) } });
  const base = "/mobile/beneficiaries/me";
  assert.equal((await request(base, accessToken)).data.linkStatus, "LINKED");
  const reason = "Moved outside the service area. Contact the office about your pending pickup.";
  assert.equal((await request(`${beneficiaryPath}/archive`, facilitator.token, { reason })).status, 403);
  assert.equal((await request(`${beneficiaryPath}/archive`, admin.token, { reason: "  " })).status, 400);
  assert.equal((await request(`${beneficiaryPath}/archive`, admin.token, { reason })).data.beneficiary.status, "ARCHIVED");
  assert.equal((await request(`${beneficiaryPath}/archive`, admin.token, { reason })).status, 200);
  assert.equal(await prisma.auditLog.count({ where: { recordId: newBeneficiaryId, action: "BENEFICIARY_ARCHIVED", userId: admin.user.userId } }), 1);
  assert.equal((await prisma.qrToken.findUniqueOrThrow({ where: { qrTokenId } })).qrStatus, "REVOKED");
  assert.equal((await prisma.enrollment.findUniqueOrThrow({ where: { beneficiaryId_programId: { beneficiaryId: newBeneficiaryId, programId } } })).status, "APPROVED");
  assert.equal(await prisma.beneficiaryDocument.count({ where: { beneficiaryId: newBeneficiaryId } }), 2);
  const ordinary = await request("/beneficiaries", admin.token);
  assert.ok(!ordinary.data.beneficiaries.some(item => item.beneficiaryId === newBeneficiaryId));
  const archived = await request("/beneficiaries?status=ARCHIVED", admin.token);
  assert.equal(archived.data.beneficiaries[0].archiveReason, reason);
  assert.equal((await request(newAccountPath, admin.token)).status, 404);
  const mobileProfile = (await request(base, accessToken)).data;
  assert.equal(mobileProfile.linkStatus, "REJECTED");
  assert.equal(mobileProfile.status, "archived");
  assert.equal(mobileProfile.archiveReason, reason);
  assert.equal(mobileProfile.isVerified, false);
  assert.equal((await request(`${base}/claim-pass`, accessToken, {})).error.code, "BENEFICIARY_ACCESS_REMOVED");
  const removalNotices = (await request(`${base}/notifications`, accessToken)).data;
  assert.equal(removalNotices.length, 1);
  assert.ok(removalNotices[0].message.includes(reason));
  assert.ok(!(await request(`${base}/notifications`, mobile)).data.some(notice => notice.id === removalNotices[0].id));

  const restorePath = `${beneficiaryPath}/restore`;
  const restoreReason = "The beneficiary was archived in error.";
  for (const actor of [facilitator, dswd]) {
    assert.equal((await request(restorePath, actor.token, { reason: restoreReason })).status, 403);
  }
  assert.equal((await request(restorePath, admin.token, { reason: "  " })).status, 400);
  const restored = await request(restorePath, admin.token, { reason: restoreReason });
  assert.equal(restored.data?.beneficiary.status, "ACTIVE", JSON.stringify(restored.error));
  assert.equal(restored.data.beneficiary.archiveReason, null);
  assert.equal((await request(restorePath, admin.token, { reason: restoreReason })).error.code, "BENEFICIARY_NOT_ARCHIVED");
  const restoreAudits = await prisma.auditLog.findMany({ where: { recordId: newBeneficiaryId, action: "BENEFICIARY_RESTORED" } });
  assert.equal(restoreAudits.length, 1);
  assert.equal(restoreAudits[0].userId, admin.user.userId);
  assert.equal(restoreAudits[0].details.reason, restoreReason);
  assert.equal(restoreAudits[0].details.restoredStatus, "ACTIVE");
  assert.equal((await request(base, accessToken)).data.linkStatus, "LINKED");
  assert.equal((await request(base, accessToken)).data.isVerified, true);
  assert.equal((await prisma.qrToken.findUniqueOrThrow({ where: { qrTokenId } })).qrStatus, "REVOKED");
  const current = await request("/beneficiaries", admin.token);
  assert.ok(current.data.beneficiaries.some(item => item.beneficiaryId === newBeneficiaryId));
  assert.equal((await request("/beneficiaries?status=ARCHIVED", admin.token)).data.pagination.total, 0);

  await prisma.beneficiary.update({ where: { beneficiaryId: newBeneficiaryId }, data: { status: "SUSPENDED" } });
  assert.equal((await request(`${beneficiaryPath}/archive`, admin.token, { reason })).status, 200);
  assert.equal((await request(restorePath, admin.token, { reason: restoreReason })).data.beneficiary.status, "SUSPENDED");
  assert.equal((await request(base, accessToken)).error.code, "ACCOUNT_INACTIVE");

  const { programId: budgetProgramId } = await prisma.program.create({ data: { ...programData, programName: "Reusable budget fixture", programCode: "TOPUP" } });
  const programPath = `/programs/${budgetProgramId}`;
  const event = await prisma.distribution.create({ data: { programId: budgetProgramId, barangayId, createdById: admin.user.userId,
    title: "Cash pickup fixture", distributionDate: new Date(), startTime: new Date("1970-01-01T08:00Z"), endTime: new Date("1970-01-01T09:00Z"),
    location: "Fixture hall", slotDurationMinutes: 60, status: "DRAFT", deliveryMode: "PHYSICAL_CASH" } });
  const [committedEnrollment, nextEnrollment] = await Promise.all(["Committed", "NewAllocation"].map(async lastName => {
    const beneficiary = await prisma.beneficiary.create({ data: { ...person, lastName, birthDate: new Date(person.birthDate) } });
    return prisma.enrollment.create({ data: { beneficiaryId: beneficiary.beneficiaryId, programId: budgetProgramId, submittedById: facilitator.user.userId, status: "APPROVED",
      reviewedAt: new Date(), reviewedById: admin.user.userId } });
  }));
  const allocation = await prisma.distributionAllocation.create({ data: { distributionId: event.distributionId, amount: 10000,
    beneficiaryId: committedEnrollment.beneficiaryId, enrollmentId: committedEnrollment.enrollmentId,
    allocatedAt: new Date(), allocatedById: admin.user.userId, allocationStatus: "ALLOCATED" } });
  const allocationPath = `/distributions/${event.distributionId}/allocations`;
  const newAllocation = { enrollmentIds: [nextEnrollment.enrollmentId] };
  assert.equal((await request(allocationPath, admin.token, newAllocation)).error?.code, "PROGRAM_BUDGET_EXCEEDED");
  const registry = await request("/programs?search=TOPUP", admin.token);
  assert.equal(registry.data?.programs[0].committedAmount, "10000.00", JSON.stringify(registry.error));
  assert.equal(registry.data.programs[0].remainingAmount, "0.00");
  assert.equal((await request(`${programPath}/intake`, dswd.token, { action: "PAUSE" }, "PATCH")).status, 200);
  const mobileCatalog = async () => (await request(`${base}/document-requirements`, mobile)).data.programs;
  assert.equal((await mobileCatalog()).some(item => item.id === budgetProgramId), false);
  assert.equal((await request(applicationPath, mobile, { programId: budgetProgramId })).error?.code, "PROGRAM_APPLICATIONS_PAUSED");
  assert.equal((await request(`${programPath}/intake`, dswd.token, { action: "RESUME" }, "PATCH")).error?.code, "PROGRAM_FUNDING_INSUFFICIENT");
  const funding = { amount: 5000, reference: "Approved fixture fund release", requestId: randomUUID() };
  assert.equal((await request(`${programPath}/funding`, facilitator.token, funding)).status, 403);
  const fundingResponses = await Promise.all([1, 2].map(() => request(`${programPath}/funding`, dswd.token, funding)));
  for (const response of fundingResponses) assert.equal(response.status, 200, JSON.stringify(response.error));
  assert.equal((await request(`${programPath}/funding`, dswd.token, { ...funding, amount: 6000 })).error?.code, "FUNDING_REQUEST_REUSED");
  const fundedProgram = (await request(programPath, admin.token)).data.program;
  assert.equal(Number(fundedProgram.budgetAmount), 15000);
  assert.equal(fundedProgram.committedAmount, "10000.00");
  assert.equal(fundedProgram.remainingAmount, "5000.00");
  assert.equal(fundedProgram.acceptingApplications, false);
  assert.equal(fundedProgram.fundingHistory.length, 1);
  const resume = { action: "RESUME", applicationStartDate: "2000-01-01", applicationEndDate: "2099-12-31" };
  assert.equal((await request(`${programPath}/intake`, dswd.token, resume, "PATCH")).status, 200);
  assert.equal((await mobileCatalog()).find(item => item.id === budgetProgramId)?.status, "active");
  assert.equal((await request(applicationPath, mobile, { programId: budgetProgramId })).data?.status, "PENDING");
  assert.equal((await request(allocationPath, admin.token, newAllocation)).status, 201);
  assert.equal((await request(`${programPath}/archive`, dswd.token, { reason })).status, 403);
  assert.equal((await request(`/programs/${programId}/archive`, admin.token, { reason })).error?.code, "PROGRAM_HAS_ACTIVE_DISTRIBUTIONS");
  assert.equal((await request(`${programPath}/archive`, admin.token, { reason })).data.program.status, "ARCHIVED");
  assert.equal((await request("/programs?search=TOPUP", admin.token)).data.programs.length, 0);
  assert.equal((await request("/programs?status=ARCHIVED", admin.token)).data.programs[0].programId, budgetProgramId);
  assert.equal((await mobileCatalog()).find(item => item.id === budgetProgramId)?.status, "closed");
  assert.equal(await prisma.enrollment.count({ where: { programId: budgetProgramId } }), 3);
  assert.equal((await prisma.distributionAllocation.findUniqueOrThrow({ where: { allocationId: allocation.allocationId } })).amount.toNumber(), 10000);
  assert.equal((await request(`${programPath}/restore`, admin.token, { reason: restoreReason })).data.program.status, "ACTIVE");
  assert.equal((await request(programPath, admin.token)).data.program.acceptingApplications, false);
  assert.equal((await request(`${programPath}/intake`, dswd.token, resume, "PATCH")).status, 200);
  assert.equal((await mobileCatalog()).find(item => item.id === budgetProgramId)?.acceptingApplications, true);

  await t.test("Reopen a cancelled program and discard an unused draft without changing enrollments", async () => {
    const eventPath = `/distributions/${event.distributionId}`;
    assert.equal((await request(`${programPath}/cancel`, admin.token, {})).data.program.status, "CANCELLED");
    assert.equal((await request(`${eventPath}/open`, admin.token, {})).error?.code, "DISTRIBUTION_PROGRAM_CANCELLED");
    assert.equal((await mobileCatalog()).find(item => item.id === budgetProgramId)?.acceptingApplications, false);

    const reopen = { ...resume, action: "REOPEN", reason: "The assistance office authorized a new application period." };
    assert.equal((await request(`${programPath}/intake`, dswd.token, reopen, "PATCH")).error?.code, "PROGRAM_REOPEN_FORBIDDEN");
    assert.equal((await request(`${programPath}/intake`, admin.token, { ...reopen, reason: "" }, "PATCH")).status, 400);
    assert.equal((await request(`${programPath}/intake`, admin.token, { ...reopen, applicationEndDate: "2000-02-01" }, "PATCH")).error?.code, "PROGRAM_APPLICATION_CLOSED");
    assert.equal((await request(`${programPath}/intake`, admin.token, reopen, "PATCH")).data.program.status, "ACTIVE");
    assert.equal((await mobileCatalog()).find(item => item.id === budgetProgramId)?.acceptingApplications, true);
    const reopenedAudit = await prisma.auditLog.findFirstOrThrow({ where: { recordId: budgetProgramId, action: "PROGRAM_REOPENED" } });
    assert.equal(reopenedAudit.userId, admin.user.userId);
    assert.equal(reopenedAudit.details.reason, reopen.reason);

    const eligibility = async distributionId => (await request(`/distributions/${distributionId}/eligible-enrollments`, admin.token)).data;
    assert.equal((await eligibility(event.distributionId)).summary.approvedInBarangayCount, 2);
    assert.equal((await eligibility(event.distributionId)).pagination.total, 0);
    const adjacentEvent = await prisma.distribution.create({ data: { programId: budgetProgramId, barangayId: barangays[1].barangayId,
      createdById: admin.user.userId, title: "Neighbouring barangay fixture", distributionDate: event.distributionDate,
      startTime: event.startTime, endTime: event.endTime, location: "Fixture hall", slotDurationMinutes: 60, status: "DRAFT" } });
    assert.equal((await eligibility(adjacentEvent.distributionId)).summary.approvedInBarangayCount, 0);
    assert.equal((await request(`${eventPath}/cancel`, admin.token, {})).data.distribution.status, "CANCELLED");
    assert.equal(await prisma.distributionAllocation.count({ where: { distributionId: event.distributionId, allocationStatus: "CANCELLED" } }), 2);
    assert.equal(await prisma.enrollment.count({ where: { programId: budgetProgramId, status: "APPROVED" } }), 2);
  });

  await t.test("distribution conflicts follow generated sessions and release both windows when closed", async () => {
    const distributionDate = "2098-12-03";
    const laterDate = "2098-12-04";
    const input = {
      programId: secondProgramId, barangayId, distributionDate, title: "Draft scheduling fixture",
      startTime: "16:00", endTime: "18:40", slotDurationMinutes: 40, location: "Fixture hall",
    };
    const create = (override = {}) => request("/distributions", admin.token, { ...input, ...override });
    const event = await create();
    assert.equal(event.status, 201, event.error?.message);
    const { distributionId } = event.data.distribution;
    const summaryConflict = await create({ title: "Same summary with no sessions" });
    assert.equal(summaryConflict.error?.code, "DISTRIBUTION_TIME_CONFLICT");
    assert.match(summaryConflict.error.message, /Draft scheduling fixture.*16:00–18:40/);

    const generate = (id, sessions) => request(`/distributions/${id}/slots/generate`, admin.token, {
      sessions: sessions.map(({ date, startTime, endTime }) => ({
        date, startTime, endTime, label: "Service session", location: "Fixture hall", capacity: 10,
      })),
    });
    const slots = await generate(distributionId, [
      { date: distributionDate, startTime: "13:00", endTime: "15:00" },
      { date: laterDate, startTime: "07:00", endTime: "09:00" },
    ]);
    assert.equal(slots.status, 201, slots.error?.message);
    const summaryAvailable = await create({ title: "New event in the released window" });
    assert.equal(summaryAvailable.status, 201, summaryAvailable.error?.message);
    const laterInput = { distributionDate: laterDate, startTime: "07:40", endTime: "08:20" };
    const laterConflict = await create(laterInput);
    assert.equal(laterConflict.status, 409);
    assert.equal(laterConflict.error.details.conflictingDistributionId, distributionId);
    assert.match(laterConflict.error.message, /2098-12-04, 07:40–08:20 Philippine time/);
    const adjacent = await create({ startTime: "15:00", endTime: "15:40", title: "Adjacent event" });
    assert.equal(adjacent.status, 201, adjacent.error?.message);
    const sessionConflict = await generate(adjacent.data.distribution.distributionId, [
      { date: distributionDate, startTime: "16:00", endTime: "16:40" },
    ]);
    assert.equal(sessionConflict.error?.code, "DISTRIBUTION_SESSION_TIME_CONFLICT");
    assert.equal(sessionConflict.error.details.conflictingDistributionId, summaryAvailable.data.distribution.distributionId);

    await prisma.distribution.update({ where: { distributionId }, data: { status: "CLOSED", closedAt: new Date() } });
    const afterClosure = await create(laterInput);
    assert.equal(afterClosure.status, 201, afterClosure.error?.message);
  });

  await t.test("Admin moves the existing record to the verified number and revokes the old login", async recovery => {
    const password = { newPassword: "FixtureOnly2026" };
    assert.equal((await request(`${base}/password`, mobile, password, "PUT")).status, 200);
    const replacementNumber = "+639170000003";
    const replacementRegistration = await request("/mobile/auth/register", null, { ...person, contactNumber: replacementNumber, sex: "female" });
    const newSession = await request("/mobile/auth/otp/verify", null, { contactNumber: replacementNumber, purpose: "register", code: replacementRegistration.data.developmentOtp });
    assert.equal(newSession.status, 200, JSON.stringify(newSession.error));
    const newMobile = newSession.data.accessToken;
    assert.equal((await request(`${base}/password`, newMobile, password, "PUT")).status, 200);
    const registrationForm = new FormData();
    registrationForm.append("submission", JSON.stringify({ kind: "REGISTRATION", details: person, documents: [{ documentType: "VALID_ID" }],
      photoIdIndex: 0, consentVersion: "mobile-intake-selfie-v1", consentGiven: true }));
    registrationForm.append("documents", image, "replacement-number-photo-id.jpg");
    registrationForm.append("selfie", image, "replacement-number-selfie.jpg");
    const newIntake = await request("/mobile/intakes", newMobile, registrationForm);
    assert.equal(newIntake.status, 200, JSON.stringify(newIntake.error));
    const recoveryIntake = newIntake.data.intake;
    const recoveryPath = `/mobile-account-requests/${recoveryIntake.intakeId}`;
    const recoveryRequest = (await request(recoveryPath, admin.token)).data.account;
    const transfer = { decision: "TRANSFER", beneficiaryId, confirmedIdentity: true, revision: recoveryRequest.revision,
      intakeRevision: recoveryIntake.revision, note: "Lost the old SIM. Staff verified the original ID and the new login." };
    assert.equal((await request(`${recoveryPath}/decision`, facilitator.token, transfer)).error?.code, "MOBILE_TRANSFER_FORBIDDEN");
    assert.equal((await request(`${recoveryPath}/decision`, admin.token, transfer)).error?.code, "INTAKE_FACE_REVIEW_REQUIRED");
    const matched = await request(`/mobile-account-requests/intakes/${recoveryIntake.intakeId}/face-check`, admin.token, { revision: recoveryIntake.revision, beneficiaryId });
    assert.equal(matched.data?.result, "MATCHED", JSON.stringify(matched.error ?? matched.data));
    const priorRecordCounts = await Promise.all([prisma.enrollment.count({ where: { beneficiaryId } }), prisma.beneficiaryDocument.count({ where: { beneficiaryId } })]);
    const priorFace = (await request(`${base}/biometrics`, mobile)).data;
    assert.equal(priorFace.profile.status, "enrolled");
    assert.equal(priorFace.consent.status, "active");
    const { attachRealtimeServer } = await import("../src/realtime/socket.js");
    io ??= attachRealtimeServer(server);
    const socketUrl = `http://127.0.0.1:${server.address().port}/mobile`;
    const socketOptions = { transports: ["websocket"], reconnection: false, forceNew: true };
    const oldSocket = connectSocket(socketUrl, { ...socketOptions, auth: { token: mobile } });
    const newSocket = connectSocket(socketUrl, { ...socketOptions, auth: { token: newMobile } });
    recovery.after(() => { oldSocket.close(); newSocket.close(); });
    const [oldReady, newReady] = await Promise.all([oldSocket, newSocket].map(socket => once(socket, "realtime.ready", { signal: AbortSignal.timeout(5_000) })));
    assert.equal(oldReady[0].linked, true);
    assert.equal(newReady[0].linked, false);
    const liveResults = Promise.all([
      once(oldSocket, "disconnect", { signal: AbortSignal.timeout(5_000) }),
      once(newSocket, "beneficiary.updated", { signal: AbortSignal.timeout(5_000) }),
    ]);
    const transferResponses = await Promise.all([1, 2].map(() => request(`${recoveryPath}/decision`, admin.token, { ...transfer, intakeRevision: matched.data.revision })));
    assert.deepEqual(transferResponses.map(result => result.status).sort(), [200, 409], JSON.stringify(transferResponses.map(result => result.error)));
    const [[disconnectReason], [update]] = await liveResults;
    assert.equal(disconnectReason, "io server disconnect");
    assert.equal(update.data.type, "MOBILE_ACCOUNT_UPDATED");
    assert.equal((await request(base, newMobile)).data.id, beneficiaryId);
    assert.equal((await request(base, newMobile)).data.identityStatus, "APPROVED");
    const restoredFace = (await request(`${base}/biometrics`, newMobile)).data;
    assert.deepEqual(restoredFace.profile, priorFace.profile);
    assert.equal(restoredFace.consent.id, priorFace.consent.id);
    assert.equal((await request("/mobile/intakes", newMobile)).data.intakes.some(intake => intake.kind === "REGISTRATION" && intake.status === "CORRECTION"), false);
    assert.equal((await request(base, mobile)).status, 401);
    const relogin = number => request("/mobile/auth/password/login", null, { contactNumber: number, password: password.newPassword });
    const [oldNumberLogin, newNumberLogin] = await Promise.all([relogin(contactNumber), relogin(replacementNumber)]);
    assert.equal(newNumberLogin.data?.beneficiary.id, beneficiaryId, JSON.stringify(newNumberLogin.error));
    const oldNumberToken = oldNumberLogin.data?.accessToken;
    const oldProfile = await request(base, oldNumberToken);
    assert.equal(oldProfile.data?.linkStatus, "REJECTED");
    assert.match(oldProfile.data.linkNote, /another mobile number/);
    assert.equal((await request(`${base}/documents`, oldNumberToken)).error?.code, "LINK_REQUIRED");
    assert.equal((await request("/mobile/intakes", oldNumberToken)).data.intakes.length, 0);
    assert.deepEqual(await Promise.all([prisma.enrollment.count({ where: { beneficiaryId } }), prisma.beneficiaryDocument.count({ where: { beneficiaryId } })]), priorRecordCounts);
    assert.equal(await prisma.auditLog.count({ where: { recordId: waiting.accountId, action: "MOBILE_ACCOUNT_TRANSFERRED", userId: admin.user.userId } }), 1);
    await prisma.biometricConsent.update({ where: { consentId }, data: { retentionUntil: new Date(Date.now() - 1_000) } });
    assert.equal((await request(`${base}/biometrics`, newMobile)).data.profile.status, "expired");
    assert.equal((await request(base, newMobile)).data.identityStatus, "APPROVED");

    await recovery.test("Admin can delete the archived applicant's mobile login and reuse its number", async () => {
      const archivedPath = `/beneficiaries/${beneficiaryId}`;
      assert.equal((await request(`${archivedPath}/archive`, admin.token, { reason: "Fixture access archived before account removal." })).status, 200);
      const before = await prisma.beneficiary.findUniqueOrThrow({ where: { beneficiaryId } });
      const phone = await prisma.beneficiaryMobileAccount.findUniqueOrThrow({ where: { contactNumber: replacementNumber } });
      const { accountId, revision } = (await request(archivedPath, admin.token)).data.beneficiary.mobileAccountDeletion;
      assert.equal(accountId, waiting.accountId);
      assert.equal((await request(archivedPath, facilitator.token)).data.beneficiary.mobileAccountDeletion, undefined);
      const deletePath = `/mobile-account-requests/${accountId}/delete`;
      const deletion = { revision, reason: "Applicant requested a fresh phone registration." };
      assert.equal((await request(deletePath, facilitator.token, deletion)).status, 403);
      assert.equal((await request(deletePath, admin.token, { ...deletion, reason: " " })).status, 400);
      assert.equal((await request(deletePath, admin.token, { ...deletion, revision: revision - 1 })).error?.code, "MOBILE_LINK_CONFLICT");
      const { sessionId } = await prisma.beneficiaryMobileSession.findFirstOrThrow({ where: { accountId: phone.accountId }, select: { sessionId: true } });
      await prisma.beneficiaryMobilePushDevice.create({ data: { accountId: phone.accountId, sessionId, tokenHash: "a".repeat(64), tokenCiphertext: "fixture", platform: "android" } });
      const disconnected = once(newSocket, "disconnect", { signal: AbortSignal.timeout(5_000) });
      const deleted = await request(deletePath, admin.token, deletion);
      assert.equal(deleted.status, 200, JSON.stringify(deleted.error));
      const [deletedDisconnectReason] = await disconnected;
      assert.equal(deletedDisconnectReason, "io server disconnect");
      assert.equal((await request(deletePath, admin.token, deletion)).status, 200);
      assert.equal((await request(base, newMobile)).error?.code, "MOBILE_ACCOUNT_DELETED");
      assert.equal((await request(base, newNumberLogin.data.accessToken)).error?.code, "MOBILE_ACCOUNT_DELETED");
      assert.equal(await prisma.beneficiaryMobileSession.count({ where: { accountId: phone.accountId, revokedAt: null } }), 0);
      assert.equal(await prisma.beneficiaryMobilePushDevice.count({ where: { accountId: phone.accountId } }), 0);
      assert.equal(await prisma.mobileBeneficiaryAccount.count({ where: { beneficiaryId } }), 0);
      assert.deepEqual(await prisma.beneficiary.findUniqueOrThrow({ where: { beneficiaryId } }), before);
      assert.deepEqual(await Promise.all([prisma.enrollment.count({ where: { beneficiaryId } }), prisma.beneficiaryDocument.count({ where: { beneficiaryId } })]), priorRecordCounts);
      const logs = await prisma.auditLog.findMany({ where: { recordId: accountId, action: "MOBILE_ACCOUNT_DELETED" } });
      assert.equal(logs.length, 1);
      assert.equal(logs[0].userId, admin.user.userId);
      assert.equal(logs[0].details.reason, deletion.reason);
      const registeredAgain = await request("/mobile/auth/register", null, { ...person, contactNumber: replacementNumber, sex: "female" });
      assert.equal(registeredAgain.status, 201, JSON.stringify(registeredAgain.error));
      assert.notEqual((await prisma.beneficiaryMobileAccount.findUniqueOrThrow({ where: { contactNumber: replacementNumber } })).accountId, phone.accountId);
    });
  });

  await t.test("linking preserves a different official number until staff explicitly apply the verified contact", async () => {
    const applicant = { ...person, firstName: "Verified contact", lastName: "Fixture mismatch" };
    const recordNumber = "+639190095631";
    const verifiedNumber = "+639170095632";
    const { beneficiaryId: recordId } = await prisma.beneficiary.create({ data: {
      ...applicant, birthDate: new Date(applicant.birthDate), contactNumber: recordNumber,
    } });
    const signup = await request("/mobile/auth/register", null, { ...applicant, contactNumber: verifiedNumber });
    const verified = await request("/mobile/auth/otp/verify", null, { contactNumber: verifiedNumber,
      purpose: "register", code: signup.data.developmentOtp });
    const token = verified.data.accessToken;
    const submitted = await submit({ ...intakeInput, details: applicant, programId: undefined, pickupFace: undefined }, token);
    assert.equal(submitted.status, 200, JSON.stringify(submitted.error));
    const { intakeId, revision } = submitted.data.intake;
    const accountPath = `/mobile-account-requests/${intakeId}`;
    const intakePath = `/mobile-account-requests/intakes/${intakeId}`;
    const { account } = (await request(accountPath, facilitator.token)).data;
    const checked = await request(intakePath + "/face-check", facilitator.token, { beneficiaryId: recordId, revision });
    assert.equal(checked.data?.result, "MATCHED");
    const approved = await request(accountPath + "/decision", facilitator.token, {
      ...staffVerification, decision: "LINK", beneficiaryId: recordId, revision: account.revision, intakeRevision: checked.data.revision,
    });
    assert.equal(approved.status, 200, JSON.stringify(approved.error));
    assert.deepEqual(approved.data.contactMismatch, { record: recordNumber, mobile: verifiedNumber });
    const officialPath = `/beneficiaries/${recordId}`;
    const readNumber = async () => (await request(officialPath, facilitator.token)).data.beneficiary.contactNumber;
    assert.equal(await readNumber(), recordNumber);
    const reviewAudit = await prisma.auditLog.findFirstOrThrow({ where: { action: "MOBILE_ACCOUNT_LINKED", recordId: intakeId } });
    assert.equal(reviewAudit.details.contactSource, "EXISTING_RECORD");
    assert.equal(reviewAudit.details.contactNumber, recordNumber);
    assert.equal(reviewAudit.details.verifiedMobileNumber, verifiedNumber);
    const change = { contactNumber: verifiedNumber, expectedContactNumber: recordNumber };
    assert.equal((await request(officialPath, outsider.token, change, "PATCH")).status, 404);
    const stale = await request(officialPath, facilitator.token, { ...change, expectedContactNumber: null }, "PATCH");
    assert.equal(stale.error.code, "BENEFICIARY_CONTACT_CHANGED");
    const wrongMobile = await request(officialPath, facilitator.token, { ...change, contactNumber: "+639190095633" }, "PATCH");
    assert.equal(wrongMobile.error.code, "BENEFICIARY_CONTACT_CHANGED");
    assert.equal(await readNumber(), recordNumber);
    const changed = await request(officialPath, facilitator.token, change, "PATCH");
    assert.equal(changed.data?.beneficiary.contactNumber, verifiedNumber, JSON.stringify(changed.error));
    const updateAudit = await prisma.auditLog.findFirstOrThrow({ where: { action: "BENEFICIARY_UPDATED", recordId } });
    assert.deepEqual(updateAudit.details.changedFields, ["contactNumber"]);
  });
  await t.test("permanent beneficiary deletion previews and removes owned data without erasing issued or shared evidence", async () => {
    const recordPath = `/beneficiaries/${beneficiaryId}`;
    const previewPath = `${recordPath}/permanent-deletion`;
    assert.equal((await request(previewPath, facilitator.token)).status, 403);
    const loadPreview = async () => {
      const response = await request(previewPath, admin.token);
      assert.equal(response.status, 200, JSON.stringify(response.error));
      return response.data.preview;
    };
    const body = preview => ({ reason: "Remove the synthetic duplicate beneficiary.", confirmation: preview.confirmation, snapshot: preview.snapshot });
    await prisma.burialReferral.update({ where: { referralId: referral.referralId }, data: { status: "ISSUED" } });
    const protectedPreview = await loadPreview();
    assert.ok(protectedPreview.blockers.some(message => message.includes("issued burial referral")));
    assert.equal((await request(recordPath, admin.token, body(protectedPreview), "DELETE")).error.code, "BENEFICIARY_HAS_PROTECTED_RECORDS");
    assert.equal(await prisma.beneficiary.count({ where: { beneficiaryId } }), 1);
    await prisma.burialReferral.update({ where: { referralId: referral.referralId }, data: { status: "DRAFT" } });

    const documents = await prisma.beneficiaryDocument.findMany({ where: { beneficiaryId } });
    const [shared, unshared] = [...new Map(documents.map(document => [document.filePath, document])).values()];
    assert.ok(shared && unshared);
    const otherId = created.beneficiaryId;
    const retained = await prisma.beneficiaryDocument.create({ data: {
      beneficiaryId: otherId, uploadedById: admin.user.userId, documentType: shared.documentType,
      originalFileName: shared.originalFileName, mimeType: shared.mimeType, fileSize: shared.fileSize, checksum: shared.checksum, filePath: shared.filePath,
    } });
    const preview = await loadPreview();
    assert.ok(preview.counts.enrollments > 0);
    assert.ok(preview.counts.mobileSubmissions > 0);
    assert.deepEqual(preview.blockers, []);
    assert.equal((await request(recordPath, facilitator.token, body(preview), "DELETE")).status, 403);
    assert.equal((await request(recordPath, admin.token, { ...body(preview), reason: "" }, "DELETE")).status, 400);
    assert.equal((await request(recordPath, admin.token, { ...body(preview), confirmation: "DELETE another person" }, "DELETE")).status, 409);
    await prisma.notification.create({ data: { beneficiaryId, channel: "IN_APP", notificationType: "FIXTURE", message: "Fixture notification added after preview." } });
    assert.equal((await request(recordPath, admin.token, body(preview), "DELETE")).error.code, "BENEFICIARY_DELETION_CHANGED");

    const current = await loadPreview();
    const deleted = await request(recordPath, admin.token, body(current), "DELETE");
    assert.equal(deleted.status, 200, JSON.stringify(deleted.error));
    assert.equal((await request(recordPath, admin.token, body(current), "DELETE")).status, 200);
    assert.equal((await request(recordPath, admin.token)).status, 404);
    assert.equal(await prisma.enrollment.count({ where: { beneficiaryId } }), 0);
    assert.equal(await prisma.beneficiaryDocument.count({ where: { beneficiaryId } }), 0);
    assert.equal(await prisma.biometricData.count({ where: { beneficiaryId } }), 0);
    assert.equal(await prisma.mobileIntake.count({ where: { accountId: waiting.accountId } }), 0);
    assert.equal(await prisma.mobileBeneficiaryAccount.count({ where: { accountId: waiting.accountId } }), 0);
    assert.equal(await prisma.beneficiary.count({ where: { beneficiaryId: otherId } }), 1);
    const retainedDocument = await prisma.beneficiaryDocument.findUniqueOrThrow({ where: { documentId: retained.documentId } });
    assert.equal(retainedDocument.filePath, shared.filePath);
    assert.equal(await prisma.auditLog.count({ where: { recordId: beneficiaryId, userId: admin.user.userId, action: "BENEFICIARY_PERMANENTLY_DELETED" } }), 1);
    const { removeQueuedBeneficiaryFiles } = await import("../src/modules/beneficiaries/beneficiaryFileDeletion.service.js");
    const { resolveBeneficiaryDocumentPath } = await import("../src/modules/documents/beneficiaryDocument.service.js");
    assert.ok(await prisma.pendingBeneficiaryFileDeletion.count() > 0);
    await removeQueuedBeneficiaryFiles();
    await access(resolveBeneficiaryDocumentPath(shared.filePath));
    await assert.rejects(access(resolveBeneficiaryDocumentPath(unshared.filePath)), { code: "ENOENT" });
    assert.equal(await prisma.pendingBeneficiaryFileDeletion.count(), 0);
  });
});
