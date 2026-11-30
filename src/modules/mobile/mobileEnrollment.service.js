import prisma from "../../lib/prisma.js";
import { AppError } from "../../utils/AppError.js";
import { assertProgramAcceptsEnrollment, assertRequiredDocuments } from "../enrollments/enrollment.service.js";
import { lockMobileSession } from "./mobile.service.js";

const enrollmentResult = { enrollmentId: true, status: true };

export async function getMobileApplicationProgram(database, programId) {
  const program = await database.program.findUnique({ where: { programId }, select: {
    programId: true, programCode: true, programName: true, status: true, applicationStartDate: true, applicationEndDate: true,
    requiredDocumentTypes: true, otherRequiredDocumentNames: true, otherRequiredDocumentName: true,
  } });
  if (!program) throw new AppError(404, "PROGRAM_NOT_FOUND", "This program is unavailable. Choose another program.");
  assertProgramAcceptsEnrollment(program);
  return program;
}

export async function submitBeneficiaryEnrollment(database, beneficiaryId, programId) {
  const identity = { beneficiaryId, programId };
  const existing = await database.enrollment.findUnique({ where: { beneficiaryId_programId: identity }, select: enrollmentResult });
  if (existing && existing.status !== "NEEDS_CORRECTION") return existing;

  const program = await getMobileApplicationProgram(database, programId);
  const documents = await database.beneficiaryDocument.findMany({ where: { beneficiaryId, reviewStatus: { in: ["SUBMITTED", "ACCEPTED"] } },
    select: { documentType: true, documentName: true, reviewStatus: true } });
  assertRequiredDocuments(program, documents);
  const submission = { submittedById: null, submittedFromMobile: true };
  const enrollment = existing ? await database.enrollment.update({ where: { enrollmentId: existing.enrollmentId, status: "NEEDS_CORRECTION" }, data: {
    ...submission, status: "PENDING", reviewedById: null, reviewedAt: null, reviewNotes: null,
  }, select: enrollmentResult }) : await database.enrollment.create({ data: { ...identity, ...submission }, select: enrollmentResult });

  await database.auditLog.create({ data: {
    actorType: "BENEFICIARY", action: existing ? "ENROLLMENT_RESUBMITTED" : "ENROLLMENT_SUBMITTED", entityAffected: "ENROLLMENT",
    recordId: enrollment.enrollmentId, details: { beneficiaryId, programId, source: "MOBILE_APP", status: enrollment.status },
  } });
  return enrollment;
}

export async function submitMobileEnrollment(session, programId) {
  try {
    return await prisma.$transaction(async tx => {
      const account = await lockMobileSession(tx, session);
      if (account.link.status !== "LINKED" || !account.beneficiaryId) {
        throw new AppError(409, "LINK_REQUIRED", "Connect your beneficiary record before applying for a program.");
      }
      return submitBeneficiaryEnrollment(tx, account.beneficiaryId, programId);
    }, { isolationLevel: "Serializable" });
  } catch (error) {
    if (["P2002", "P2025", "P2034"].includes(error.code)) {
      throw new AppError(409, "ENROLLMENT_CONCURRENT_CHANGE", "The application changed. Refresh and try again.");
    }
    throw error;
  }
}
