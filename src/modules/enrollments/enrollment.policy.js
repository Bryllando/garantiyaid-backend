import { OFFICE_STAFF_ROLES } from "../offices/office.policy.js";

export const ENROLLMENT_READ_ROLES = Object.freeze([
  "SYSTEM_ADMIN",
  "DSWD_STAFF",
  "BARANGAY_FACILITATOR",
  ...OFFICE_STAFF_ROLES,
]);

export const ENROLLMENT_SUBMIT_ROLES = Object.freeze([
  "SYSTEM_ADMIN",
  "DSWD_STAFF",
  "BARANGAY_FACILITATOR",
]);

export const ENROLLMENT_REVIEW_ROLES = Object.freeze(["SYSTEM_ADMIN", "DSWD_STAFF"]);
export const ENROLLMENT_TRIAGE_ROLES = Object.freeze([...ENROLLMENT_REVIEW_ROLES, "PROGRAM_OFFICER"]);
export const ENROLLMENT_APPROVAL_ROLES = Object.freeze([...ENROLLMENT_REVIEW_ROLES, "PROGRAM_APPROVER"]);
