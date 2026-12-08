import { OFFICE_STAFF_ROLES } from "../offices/office.policy.js";

export const PROGRAM_READ_ROLES = Object.freeze([
  "SYSTEM_ADMIN",
  "DSWD_STAFF",
  "BARANGAY_FACILITATOR",
  ...OFFICE_STAFF_ROLES,
]);

export const PROGRAM_MANAGE_ROLES = Object.freeze(["SYSTEM_ADMIN", "DSWD_STAFF"]);
