import prisma from "../../lib/prisma.js";
import { AppError } from "../../utils/AppError.js";
import { assertProgramAcceptsEnrollment, assertRequiredDocuments } from "../enrollments/enrollment.service.js";
import { ENROLLMENT_READ_ROLES } from "../enrollments/enrollment.policy.js";
import { createStaffScopeNotifications, publishStaffNotificationCreated } from "../staffNotifications/staffNotification.service.js";
import { lockMobileSession } from "./mobile.service.js";

const enrollmentResult = { enrollmentId: true, status: true };

export async function getMobileApplicationProgram(database, programId) {
  const program = await database.program.findUnique({ where: { programId }, select: {
    programId: true, programCode: true, programName: true, status: true, officeId: true, applicationStartDate: true, applicationEndDate: true, applicationsPaused: true,
    requiredDocumentTypes: true, otherRequiredDocumentNames: true, otherRequiredDocumentName: true,
  } });
  if (!program) throw new AppError(404, "PROGRAM_NOT_FOUND", "This program is unavailable. Choose another program.");
  assertProgramAcceptsEnrollment(program);
  return program;
}

export async function submitBeneficiaryEnrollment(database, beneficiaryId, programId) {
  const identity = { beneficiaryId, programId };
  const existing = await database.enrollment.findUnique({ where: { beneficiaryId_programId: identity }, select: enrollmentResult });
  if (existing && existing.status !== "NEEDS_CORRECTION") return { enrollment: existing, notifications: [] };

  const program = await getMobileApplicationProgram(database, programId);
  const documents = await database.beneficiaryDocument.findMany({ where: { beneficiaryId, reviewStatus: { in: ["SUBMITTED", "ACCEPTED"] } },
    select: { documentType: true, documentName: true, reviewStatus: true } });
  assertRequiredDocuments(program, documents);
  const submission = { submittedById: null, submittedFromMobile: true };
  const enrollment = existing ? await database.enrollment.update({ where: { enrollmentId: existing.enrollmentId, status: "NEEDS_CORRECTION" }, data: {
    ...submission, status: "PENDING", reviewedById: null, reviewedAt: null, reviewNotes: null,
  }, select: enrollmentResult }) : await database.enrollment.create({ data: { ...identity, ...submission }, select: enrollmentResult });

  const { auditId } = await database.auditLog.create({ data: {
    actorType: "BENEFICIARY", action: existing ? "ENROLLMENT_RESUBMITTED" : "ENROLLMENT_SUBMITTED", entityAffected: "ENROLLMENT",
    recordId: enrollment.enrollmentId, details: { beneficiaryId, programId, source: "MOBILE_APP", status: enrollment.status },
  }, select: { auditId: true } });
  const person = await database.beneficiary.findUniqueOrThrow({ where: { beneficiaryId }, select: {
    firstName: true, middleName: true, lastName: true, barangayId: true,
    barangay: { select: { barangayName: true } },
  } });
  const name = [person.firstName, person.middleName, person.lastName].filter(Boolean).join(" ");
  const target = `/enrollments?enrollment=${enrollment.enrollmentId}`;
  const deliveries = await createStaffScopeNotifications({
    barangayId: person.barangayId, officeId: program.officeId, notificationType: "MOBILE_ENROLLMENT_SUBMITTED",
    title: existing ? "Mobile program application resubmitted" : "New mobile program application",
    message: `${name} from Barangay ${person.barangay.barangayName} ${existing ? "resubmitted" : "applied for"} ${program.programName}.`,
    targetPaths: Object.fromEntries(ENROLLMENT_READ_ROLES.map(role => [role, target])),
    deduplicationKey: `mobile-enrollment:${auditId}`,
  }, database);
  return { enrollment, notifications: deliveries.map(({ userId, notification }) => ({ ...notification, userId })) };
}

export async function submitMobileEnrollment(session, programId) {
  const submit = () => prisma.$transaction(async tx => {
    const account = await lockMobileSession(tx, session);
    if (account.link.status !== "LINKED" || !account.beneficiaryId) {
      throw new AppError(409, "LINK_REQUIRED", "Connect your beneficiary record before applying for a program.");
    }
    return submitBeneficiaryEnrollment(tx, account.beneficiaryId, programId);
  }, { isolationLevel: "Serializable" });
  const retryable = error => ["P2002", "P2025", "P2034"].includes(error.code);
  const { enrollment, notifications } = await submit().catch(async error => {
    if (!retryable(error)) throw error;
    try {
      return await submit();
    } catch (retryError) {
      if (!retryable(retryError)) throw retryError;
      throw new AppError(409, "ENROLLMENT_CONCURRENT_CHANGE", "The application changed. Refresh and try again.");
    }
  });
  for (const notice of notifications) publishStaffNotificationCreated(notice);
  return enrollment;
}
