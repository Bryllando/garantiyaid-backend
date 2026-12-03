import { z } from "zod";
import prisma from "../../lib/prisma.js";
import { AppError } from "../../utils/AppError.js";
import { createBeneficiarySchema } from "../beneficiaries/beneficiary.schemas.js";
import { ensureActiveBarangay } from "../beneficiaries/beneficiary.service.js";
import { beneficiaryAccessScope } from "../beneficiaries/beneficiary.policy.js";
import { DELETED_MOBILE_LOGIN_ISSUER } from "./mobile.service.js";

export const profileChangeKind = "PROFILE_CHANGE";
export const profileChangeApproval = "BENEFICIARY_PROFILE_CHANGE_APPROVED";
const identityFields = ["firstName", "middleName", "lastName", "birthDate"];
const cooldown = 30 * 24 * 60 * 60 * 1_000;
export const profileChangeDetailsSchema = z.object({
  changes: createBeneficiarySchema.pick({ firstName: true, middleName: true, lastName: true, birthDate: true,
    address: true, sitioPurok: true, barangayId: true }).partial().strict().refine(value => Object.keys(value).length > 0, "Choose at least one change."),
  reason: z.string().trim().min(10).max(500),
}).strict();

export const profileChangeReviewSchema = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("APPROVE"), revision: z.int().positive(), acknowledgeOpenPickups: z.boolean().optional() }).strict(),
  z.object({ decision: z.literal("RETURN"), revision: z.int().positive(), note: z.string().trim().min(5).max(500),
    targets: z.array(z.string()).min(1).max(13) }).strict(),
  z.object({ decision: z.literal("REJECT"), revision: z.int().positive(), note: z.string().trim().min(5).max(500) }).strict(),
]);

export const changesIdentity = changes => identityFields.some(field => Object.hasOwn(changes, field));
export const canApproveProfileChange = (staff, changes) => staff.role === "SYSTEM_ADMIN"
  || (staff.role === "BARANGAY_FACILITATOR" && Object.keys(changes).every(field => ["address", "sitioPurok"].includes(field)));

export function profileChangeScope(staff) {
  return { kind: profileChangeKind, account: { status: "LINKED", issuer: { not: DELETED_MOBILE_LOGIN_ISSUER },
    beneficiary: { is: { ...beneficiaryAccessScope(staff), status: "ACTIVE" } } } };
}

export function profileValues(person, fields) {
  return Object.fromEntries(fields.map(field => [field, field === "birthDate"
    ? new Date(person[field]).toISOString().slice(0, 10) : person[field] ?? null]));
}

export function latestProfileChange(beneficiaryId, database = prisma) {
  return database.auditLog.findFirst({
    where: { action: profileChangeApproval, entityAffected: "BENEFICIARY", recordId: beneficiaryId },
    orderBy: [{ createdAt: "desc" }, { auditId: "desc" }], select: { createdAt: true, details: true },
  });
}

export async function checkProfileChangeSubmission(tx, account, intakeId, details, files) {
  const beneficiary = account.link?.beneficiary;
  if (account.link?.status !== "LINKED" || beneficiary?.status !== "ACTIVE") {
    throw new AppError(409, "LINK_REQUIRED", "Link your mobile account to an active beneficiary record before requesting a change.");
  }
  const pending = await tx.mobileIntake.findFirst({ where: { kind: profileChangeKind, status: { in: ["SUBMITTED", "CORRECTION"] },
    intakeId: { not: intakeId }, account: { beneficiaryId: beneficiary.beneficiaryId } }, select: { intakeId: true } });
  if (pending) throw new AppError(409, "PROFILE_CHANGE_PENDING", "You already have a profile change request in progress.", pending);

  const latest = await latestProfileChange(beneficiary.beneficiaryId, tx);
  const nextAllowedAt = latest && new Date(latest.createdAt.getTime() + cooldown);
  if (nextAllowedAt && nextAllowedAt > new Date()) {
    throw new AppError(409, "PROFILE_CHANGE_COOLDOWN", "Wait 30 days after your last approved profile change.", { nextAllowedAt });
  }

  const { changes } = details;
  const fields = Object.keys(changes);
  const current = profileValues(beneficiary, fields);
  details.changes = profileValues(changes, fields);
  if (fields.some(field => details.changes[field] === current[field])) {
    throw new AppError(422, "PROFILE_CHANGE_UNCHANGED", "Include only values that differ from your official record.");
  }
  if (changesIdentity(changes) && !files.some(file => ["VALID_ID", "BIRTH_CERTIFICATE", "OTHER"].includes(file.documentType))) {
    throw new AppError(422, "PROFILE_CHANGE_EVIDENCE_REQUIRED", "Attach a document supporting the name or birth date change.");
  }
  if (changes.barangayId) {
    if (!files.some(file => ["BARANGAY_CERTIFICATE", "PROOF_OF_RESIDENCY"].includes(file.documentType))) {
      throw new AppError(422, "PROFILE_CHANGE_RESIDENCY_REQUIRED", "Attach proof of residency for the requested barangay.");
    }
    await ensureActiveBarangay(changes.barangayId, tx);
  }
  return current;
}

export async function countOpenPickups(database, beneficiary, changes) {
  if (!changes.barangayId || changes.barangayId === beneficiary.barangayId) return 0;
  const distribution = { barangayId: beneficiary.barangayId, status: "OPEN" };
  const [schedules, allocations] = await Promise.all([
    database.schedule.findMany({ where: { beneficiaryId: beneficiary.beneficiaryId, distribution,
      status: { in: ["SCHEDULED", "CHECKED_IN"] } }, select: { distributionId: true } }),
    database.distributionAllocation.findMany({ where: { beneficiaryId: beneficiary.beneficiaryId, distribution,
      allocationStatus: "ALLOCATED" }, select: { distributionId: true } }),
  ]);
  return new Set([...schedules, ...allocations].map(item => item.distributionId)).size;
}
