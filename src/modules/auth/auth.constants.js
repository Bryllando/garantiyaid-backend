import { OFFICE_STAFF_ROLES } from "../offices/office.policy.js";

export const STAFF_ROLES = Object.freeze([
  "SYSTEM_ADMIN",
  "DSWD_STAFF",
  "BARANGAY_FACILITATOR",
  ...OFFICE_STAFF_ROLES,
]);

export const USERNAME_LOGIN_ROLES = Object.freeze([
  "SYSTEM_ADMIN",
  "BARANGAY_FACILITATOR",
]);

export const ROLE_PERMISSIONS = Object.freeze({
  SYSTEM_ADMIN: ["*"],
  DSWD_STAFF: [
    "programs:manage",
    "enrollments:review",
    "distributions:monitor",
    "wallets:manage",
    "biometrics:read",
    "biometric-consents:manage",
    "reports:read",
  ],
  BARANGAY_FACILITATOR: ["beneficiaries:manage", "documents:manage", "schedules:manage", "claims:verify", "biometrics:manage"],
  PROGRAM_OFFICER: ["office:read", "enrollments:review", "reports:read", "audit:read"],
  PROGRAM_APPROVER: ["office:read", "enrollments:approve", "claims:authorize", "reports:read", "audit:read"],
});
