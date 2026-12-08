import { AppError } from "../../utils/AppError.js";

export const OFFICE_STAFF_ROLES = Object.freeze(["PROGRAM_OFFICER", "PROGRAM_APPROVER"]);
export const isOfficeStaff = (user) => OFFICE_STAFF_ROLES.includes(user?.role);

export function programOwnershipWhere(user) {
  if (isOfficeStaff(user)) {
    if (!user.officeId) throw new AppError(403, "OFFICE_ASSIGNMENT_REQUIRED", "Your staff account needs an assigned office.");
    return { officeId: user.officeId };
  }
  if (user?.role === "DSWD_STAFF") return { officeId: null };
  return {};
}
