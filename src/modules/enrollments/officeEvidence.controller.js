import { access } from "node:fs/promises";
import { z } from "zod";
import prisma from "../../lib/prisma.js";
import { AppError } from "../../utils/AppError.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { clientIpAddress } from "../../utils/clientIp.js";
import { resolveBeneficiaryDocumentPath } from "../documents/beneficiaryDocument.service.js";
import { assertIndependentReviewer, getEnrollmentOrThrow } from "./enrollment.service.js";

export const officeEvidenceParams = z.object({ enrollmentId: z.uuid(), documentId: z.uuid() });

function findEvidence(enrollment, documentId) {
  const document = enrollment.program.officeId && enrollment.beneficiary.documents.find(item => item.documentId === documentId);
  if (!document) throw new AppError(404, "DOCUMENT_NOT_FOUND", "Document was not found in this enrollment.");
  return document;
}

function evidenceAudit(req, enrollment, document, action, details = {}) {
  return {
    userId: req.auth.userId, action, entityAffected: "ENROLLMENT", recordId: enrollment.enrollmentId,
    programId: enrollment.programId, ipAddress: clientIpAddress(req),
    details: { beneficiaryId: enrollment.beneficiaryId, documentId: document.documentId, documentType: document.documentType, ...details },
  };
}

export const downloadOfficeEvidence = asyncHandler(async (req, res, next) => {
  const { enrollmentId, documentId } = req.validatedParams;
  const enrollment = await getEnrollmentOrThrow(enrollmentId, req.staffUser);
  const evidence = findEvidence(enrollment, documentId);
  const document = await prisma.beneficiaryDocument.findFirst({ where: { documentId, beneficiaryId: enrollment.beneficiaryId, reviewStatus: { not: "REMOVED" } }, select: { filePath: true, mimeType: true, originalFileName: true } });
  if (!document) throw new AppError(404, "DOCUMENT_NOT_FOUND", "Document was not found in this enrollment.");
  const filePath = resolveBeneficiaryDocumentPath(document.filePath);
  await access(filePath).catch(() => { throw new AppError(404, "DOCUMENT_FILE_NOT_FOUND", "Stored document file was not found."); });
  await prisma.auditLog.create({ data: evidenceAudit(req, enrollment, evidence, "ENROLLMENT_DOCUMENT_DOWNLOADED") });
  res.set("Cache-Control", "private, no-store").type(document.mimeType);
  return res.download(filePath, document.originalFileName, error => { if (error && !res.headersSent) next(error); });
});

export const reviewOfficeEvidence = asyncHandler(async (req, res) => {
  const { enrollmentId, documentId } = req.validatedParams;
  const { decision, reason } = req.validatedBody;
  const document = await prisma.$transaction(async tx => {
    const enrollment = await getEnrollmentOrThrow(enrollmentId, req.staffUser, tx);
    assertIndependentReviewer(enrollment, req.auth.userId);
    const evidence = findEvidence(enrollment, documentId);
    if (enrollment.status !== "FOR_VALIDATION" || evidence.reviewStatus !== "SUBMITTED") {
      throw new AppError(409, "DOCUMENT_REVIEW_LOCKED", "Review submitted evidence while the application is under review.");
    }
    const reviewNotes = decision === "REJECTED" ? reason : null;
    await tx.enrollmentDocumentReview.create({ data: { enrollmentId, documentId, reviewStatus: decision, reviewNotes } });
    await tx.auditLog.create({ data: evidenceAudit(req, enrollment, evidence, decision === "ACCEPTED" ? "ENROLLMENT_DOCUMENT_ACCEPTED" : "ENROLLMENT_DOCUMENT_REJECTED", { reason: reviewNotes }) });
    return { ...evidence, reviewStatus: decision, reviewNotes };
  }, { isolationLevel: "Serializable" }).catch(error => {
    if (["P2002", "P2034"].includes(error.code)) throw new AppError(409, "DOCUMENT_REVIEW_CHANGED", "Document review changed. Refresh the application.");
    throw error;
  });
  res.json({ success: true, data: { document } });
});
