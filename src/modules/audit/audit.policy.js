import { AppError } from "../../utils/AppError.js";
import { isOfficeStaff, OFFICE_STAFF_ROLES, programOwnershipWhere } from "../offices/office.policy.js";

export const AUDIT_LOG_READ_ROLES = Object.freeze([
  "SYSTEM_ADMIN",
  "DSWD_STAFF",
  ...OFFICE_STAFF_ROLES,
]);

export function assertAuditLogReadAllowed(staffUser) {
  if (!staffUser || !AUDIT_LOG_READ_ROLES.includes(staffUser.role)) {
    throw new AppError(
      403,
      "FORBIDDEN",
      "This account cannot view audit logs.",
    );
  }
}

export function auditAccessWhere(user) {
  if (isOfficeStaff(user)) return { program: programOwnershipWhere(user) };
  if (user?.role === "DSWD_STAFF") return { OR: [{ programId: null }, { program: programOwnershipWhere(user) }] };
  return {};
}
