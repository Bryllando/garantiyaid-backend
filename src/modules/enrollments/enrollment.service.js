import prisma from "../../lib/prisma.js";
import { AppError } from "../../utils/AppError.js";
import { philippineDate } from "../../lib/philippine-date.js";
import { beneficiarySelect } from "../beneficiaries/beneficiary.service.js";
import { beneficiaryDocumentSelect } from "../documents/beneficiaryDocument.service.js";
import { programSelect } from "../programs/program.service.js";
import { programOwnershipWhere } from "../offices/office.policy.js";

const enrollmentStaffSelect = {
  userId: true,
  employeeId: true,
  username: true,
  fullName: true,
  role: true,
};

export const enrollmentSelect = {
  enrollmentId: true,
  beneficiaryId: true,
  programId: true,
  submittedById: true,
  submittedFromMobile: true,
  enrollmentDate: true,
  status: true,
  reviewedById: true,
  reviewNotes: true,
  reviewedAt: true,
  eligibilitySnapshot: true,
  createdAt: true,
  updatedAt: true,
  beneficiary: {
    select: {
      ...beneficiarySelect,
      documents: {
        where: { reviewStatus: { not: "REMOVED" } },
        select: beneficiaryDocumentSelect,
        orderBy: { createdAt: "desc" },
      },
    },
  },
  program: { select: programSelect },
  documentReviews: { select: { documentId: true, reviewStatus: true, reviewNotes: true } },
  submittedBy: { select: enrollmentStaffSelect },
  reviewedBy: { select: enrollmentStaffSelect },
};

export function enrollmentAccessWhere(staffUser) {
  const ownership = programOwnershipWhere(staffUser);
  if (Object.hasOwn(ownership, "officeId")) return { program: ownership };
  if (staffUser.role !== "BARANGAY_FACILITATOR") {
    return {};
  }

  if (!staffUser.barangayId) {
    throw new AppError(
      403,
      "BARANGAY_ASSIGNMENT_REQUIRED",
      "This facilitator has no assigned barangay.",
    );
  }

  return { beneficiary: { barangayId: staffUser.barangayId } };
}

export function programRequiresDocument(program, document) {
  if (!program.requiredDocumentTypes.includes(document.documentType)) return false;
  if (document.documentType !== "OTHER") return true;
  const names = program.otherRequiredDocumentNames?.length ? program.otherRequiredDocumentNames
    : program.otherRequiredDocumentName ? [program.otherRequiredDocumentName] : [];
  const normalize = value => value?.trim().toLowerCase().replace(/\s+/g, " ");
  return !names.length || names.some(name => normalize(name) === normalize(document.documentName));
}

export function enrollmentDocuments({ documentReviews = [], ...enrollment }) {
  if (!enrollment.program.officeId) return enrollment;
  const reviews = new Map(documentReviews.map(review => [review.documentId, review]));
  const documents = enrollment.beneficiary.documents.filter(document => programRequiresDocument(enrollment.program, document)).map(document => {
    const review = reviews.get(document.documentId);
    const previouslyAccepted = enrollment.status === "APPROVED" && document.reviewStatus === "ACCEPTED" &&
      document.reviewedAt && document.reviewedAt <= enrollment.reviewedAt;
    return { ...document, reviewStatus: review?.reviewStatus ?? (previouslyAccepted ? "ACCEPTED" : "SUBMITTED"), reviewNotes: review?.reviewNotes ?? null, reviewedBy: null, reviewedById: null, reviewedAt: null };
  });
  return { ...enrollment, beneficiary: { ...enrollment.beneficiary, documents } };
}

export function assertIndependentReviewer(enrollment, reviewerId) {
  if (enrollment.submittedById === reviewerId) {
    throw new AppError(403, "INDEPENDENT_REVIEW_REQUIRED", "A different authorized staff member must review an enrollment you submitted.");
  }
}

export async function getEnrollmentOrThrow(enrollmentId, staffUser, database = prisma) {
  const enrollment = await database.enrollment.findFirst({
    where: {
      enrollmentId,
      ...enrollmentAccessWhere(staffUser),
    },
    select: enrollmentSelect,
  });

  if (!enrollment) {
    throw new AppError(404, "ENROLLMENT_NOT_FOUND", "Beneficiary enrollment was not found.");
  }

  return enrollmentDocuments(enrollment);
}

export function assertRequiredDocuments(program, documents, { acceptedOnly = false } = {}) {
  const allowedReviewStatuses = acceptedOnly
    ? new Set(["ACCEPTED"])
    : new Set(["SUBMITTED", "ACCEPTED"]);
  const available = documents.filter(document => allowedReviewStatuses.has(document.reviewStatus));
  const names = program.otherRequiredDocumentNames?.length ? program.otherRequiredDocumentNames
    : program.otherRequiredDocumentName ? [program.otherRequiredDocumentName] : [];
  const normalize = value => value?.trim().toLowerCase().replace(/\s+/g, " ");
  const missingOtherDocumentNames = program.requiredDocumentTypes.includes("OTHER")
    ? names.filter(name => !available.some(document => document.documentType === "OTHER" && normalize(document.documentName) === normalize(name))) : [];
  const missingDocumentTypes = program.requiredDocumentTypes.filter(
    documentType => documentType === "OTHER" && names.length ? missingOtherDocumentNames.length > 0 : !available.some(document => document.documentType === documentType),
  );

  if (missingDocumentTypes.length > 0) {
    throw new AppError(
      409,
      acceptedOnly ? "REQUIRED_DOCUMENTS_NOT_ACCEPTED" : "MISSING_REQUIRED_DOCUMENTS",
      acceptedOnly
        ? "The authorized reviewer must accept every program-required document before enrollment approval."
        : "Upload submitted or accepted documents for every program-required type before enrollment submission.",
      acceptedOnly
        ? { unacceptedDocumentTypes: missingDocumentTypes, ...(missingOtherDocumentNames.length ? { missingOtherDocumentNames } : {}) }
        : { missingDocumentTypes, ...(missingOtherDocumentNames.length ? { missingOtherDocumentNames } : {}) },
    );
  }
}

export function enrollmentApplicationDate(now = new Date()) {
  return new Date(`${philippineDate(now)}T00:00:00.000Z`);
}

export function openProgramEnrollmentWhere(today = enrollmentApplicationDate()) {
  return { status: "ACTIVE", applicationsPaused: false, AND: [
    { OR: [{ applicationStartDate: null }, { applicationStartDate: { lte: today } }] },
    { OR: [{ applicationEndDate: null }, { applicationEndDate: { gte: today } }] },
  ] };
}

function programApplicationIssue(program, today) {
  if (program.status !== "ACTIVE") return ["PROGRAM_NOT_ACCEPTING_ENROLLMENTS", "Only active assistance programs accept beneficiary enrollments."];
  if (program.applicationsPaused) return ["PROGRAM_APPLICATIONS_PAUSED", "This program has paused applications. Existing applications are available in your history."];
  if (program.applicationStartDate && today < program.applicationStartDate) {
    return ["PROGRAM_APPLICATION_NOT_STARTED", "The program application period has not started."];
  }
  if (program.applicationEndDate && today > program.applicationEndDate) {
    return ["PROGRAM_APPLICATION_CLOSED", "The program application period has ended."];
  }
  return null;
}

export function programAcceptsEnrollment(program, today) {
  return programApplicationIssue(program, today) === null;
}

export function assertProgramAcceptsEnrollment(program, now = new Date()) {
  const issue = programApplicationIssue(program, enrollmentApplicationDate(now));
  if (issue) throw new AppError(409, ...issue);
}

export function assertEnrollmentStatus(enrollment, allowedStatuses, action) {
  if (!allowedStatuses.includes(enrollment.status)) {
    throw new AppError(
      409,
      "INVALID_ENROLLMENT_TRANSITION",
      `${action} is not allowed while enrollment status is ${enrollment.status}.`,
    );
  }
}
