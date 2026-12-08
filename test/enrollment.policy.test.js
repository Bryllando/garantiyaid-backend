import test from "node:test";
import assert from "node:assert/strict";
import {
  ENROLLMENT_READ_ROLES,
  ENROLLMENT_REVIEW_ROLES,
  ENROLLMENT_SUBMIT_ROLES,
} from "../src/modules/enrollments/enrollment.policy.js";
import {
  assertEnrollmentStatus,
  assertIndependentReviewer,
  assertProgramAcceptsEnrollment,
  assertRequiredDocuments,
  enrollmentAccessWhere,
} from "../src/modules/enrollments/enrollment.service.js";

const barangayId = "11111111-1111-4111-8111-111111111111";

test('each named Other requirement needs its own submitted and accepted document', () => {
  const program = { requiredDocumentTypes: ['OTHER'], otherRequiredDocumentNames: ['Request letter', 'Certificate of indigency'] };
  const docs = [{ documentType: 'OTHER', documentName: ' request LETTER ', reviewStatus: 'ACCEPTED' }];
  assert.throws(() => assertRequiredDocuments(program, docs), error => error.details.missingOtherDocumentNames[0] === 'Certificate of indigency');
  docs.push({ documentType: 'OTHER', documentName: 'Certificate of indigency', reviewStatus: 'SUBMITTED' });
  assert.doesNotThrow(() => assertRequiredDocuments(program, docs));
  assert.throws(() => assertRequiredDocuments(program, docs, { acceptedOnly: true }), error => error.code === 'REQUIRED_DOCUMENTS_NOT_ACCEPTED');
  docs[1].reviewStatus = 'ACCEPTED';
  assert.doesNotThrow(() => assertRequiredDocuments(program, docs, { acceptedOnly: true }));
  assert.throws(() => assertRequiredDocuments(program, [{ documentType: 'OTHER', reviewStatus: 'ACCEPTED' }]), error => error.details.missingOtherDocumentNames.length === 2);
});

test("staff enrollment roles distinguish submission, review and read access", () => {
  assert.deepEqual(ENROLLMENT_SUBMIT_ROLES, ["SYSTEM_ADMIN", "DSWD_STAFF", "BARANGAY_FACILITATOR"]);
  assert.deepEqual(ENROLLMENT_REVIEW_ROLES, ["SYSTEM_ADMIN", "DSWD_STAFF"]);
  assert.deepEqual(ENROLLMENT_READ_ROLES, [
    "SYSTEM_ADMIN",
    "DSWD_STAFF",
    "BARANGAY_FACILITATOR",
    "PROGRAM_OFFICER",
    "PROGRAM_APPROVER",
  ]);
});

test("an enrollment submitter cannot review the same case", () => {
  assert.throws(
    () => assertIndependentReviewer({ submittedById: "staff-1" }, "staff-1"),
    (error) => error.code === "INDEPENDENT_REVIEW_REQUIRED",
  );
  assert.doesNotThrow(() => assertIndependentReviewer({ submittedById: "staff-1" }, "staff-2"));
});

test("facilitator enrollment access is limited to the assigned barangay", () => {
  assert.deepEqual(enrollmentAccessWhere({
    role: "BARANGAY_FACILITATOR",
    barangayId,
  }), { beneficiary: { barangayId } });
  assert.deepEqual(enrollmentAccessWhere({ role: "DSWD_STAFF", barangayId: null }), { program: { officeId: null } });
  assert.throws(
    () => enrollmentAccessWhere({ role: "BARANGAY_FACILITATOR", barangayId: null }),
    (error) => error.code === "BARANGAY_ASSIGNMENT_REQUIRED",
  );
});

test("submission fails when a program-required document is missing", () => {
  assert.doesNotThrow(() => assertRequiredDocuments(
    { requiredDocumentTypes: ["VALID_ID"] },
    [{ documentType: "VALID_ID", reviewStatus: "SUBMITTED" }],
  ));
  assert.throws(
    () => assertRequiredDocuments(
      { requiredDocumentTypes: ["VALID_ID", "BARANGAY_CERTIFICATE"] },
      [{ documentType: "VALID_ID", reviewStatus: "ACCEPTED" }],
    ),
    (error) => (
      error.code === "MISSING_REQUIRED_DOCUMENTS"
      && error.details.missingDocumentTypes[0] === "BARANGAY_CERTIFICATE"
    ),
  );
});

test("final approval requires an accepted current document for every required type", () => {
  const program = { requiredDocumentTypes: ["VALID_ID", "BARANGAY_CERTIFICATE"] };
  assert.doesNotThrow(() => assertRequiredDocuments(program, [
    { documentType: "VALID_ID", reviewStatus: "ACCEPTED" },
    { documentType: "BARANGAY_CERTIFICATE", reviewStatus: "ACCEPTED" },
  ], { acceptedOnly: true }));
  assert.throws(
    () => assertRequiredDocuments(program, [
      { documentType: "VALID_ID", reviewStatus: "SUBMITTED" },
      { documentType: "BARANGAY_CERTIFICATE", reviewStatus: "REJECTED" },
    ], { acceptedOnly: true }),
    (error) => (
      error.code === "REQUIRED_DOCUMENTS_NOT_ACCEPTED"
      && error.details.unacceptedDocumentTypes.length === 2
    ),
  );
  assert.throws(
    () => assertRequiredDocuments(
      { requiredDocumentTypes: ["VALID_ID"] },
      [{ documentType: "VALID_ID", reviewStatus: "SUPERSEDED" }],
    ),
    (error) => error.code === "MISSING_REQUIRED_DOCUMENTS",
  );
});

test("only active programs inside the application period accept submissions", () => {
  const now = new Date("2026-08-10T12:00:00.000Z");
  assert.doesNotThrow(() => assertProgramAcceptsEnrollment({
    status: "ACTIVE",
    applicationStartDate: new Date("2026-08-01T00:00:00.000Z"),
    applicationEndDate: new Date("2026-08-31T00:00:00.000Z"),
  }, now));
  assert.throws(
    () => assertProgramAcceptsEnrollment({ status: "DRAFT" }, now),
    (error) => error.code === "PROGRAM_NOT_ACCEPTING_ENROLLMENTS",
  );
  assert.throws(
    () => assertProgramAcceptsEnrollment({
      status: "ACTIVE",
      applicationEndDate: new Date("2026-08-09T00:00:00.000Z"),
    }, now),
    (error) => error.code === "PROGRAM_APPLICATION_CLOSED",
  );
});

test("program application dates follow the inclusive Philippine calendar day", () => {
  const date = new Date("2026-08-10T00:00:00.000Z");
  const program = { status: "ACTIVE", applicationStartDate: date, applicationEndDate: date };
  assert.throws(() => assertProgramAcceptsEnrollment(program, new Date("2026-08-09T15:59:59Z")), { code: "PROGRAM_APPLICATION_NOT_STARTED" });
  assert.doesNotThrow(() => assertProgramAcceptsEnrollment(program, new Date("2026-08-09T16:00:00Z")));
  assert.doesNotThrow(() => assertProgramAcceptsEnrollment(program, new Date("2026-08-10T15:59:59Z")));
  assert.throws(() => assertProgramAcceptsEnrollment(program, new Date("2026-08-10T16:00:00Z")), { code: "PROGRAM_APPLICATION_CLOSED" });
});

test("enrollment state actions cannot skip the review flow", () => {
  assert.doesNotThrow(() => assertEnrollmentStatus(
    { status: "PENDING" },
    ["PENDING"],
    "ENROLLMENT_REVIEW_STARTED",
  ));
  assert.throws(
    () => assertEnrollmentStatus(
      { status: "PENDING" },
      ["FOR_VALIDATION"],
      "ENROLLMENT_APPROVED",
    ),
    (error) => error.code === "INVALID_ENROLLMENT_TRANSITION",
  );
});
