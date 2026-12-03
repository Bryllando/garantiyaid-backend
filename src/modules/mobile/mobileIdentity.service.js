import { readFile } from "node:fs/promises";
import prisma from "../../lib/prisma.js";
import { AppError } from "../../utils/AppError.js";
import { compareIdentityPortrait, identityMatchError } from "../biometrics/biometric.service.js";
import { resolveBeneficiaryDocumentPath } from "../documents/beneficiaryDocument.service.js";
import { lockMobileSession } from "./mobile.service.js";
import { notifyBeneficiaries } from "./mobileUpdates.service.js";
import { publishBeneficiaryEvent } from "../../realtime/socket.js";

// The beneficiary's active biometric consent, whether they agreed in the app or a facilitator recorded it in person.
// Without a consentId: any active consent, so a consent renewed after the selfie still lets the Admin decide.
const activeConsent = (beneficiaryId, consentId) => ({
  beneficiaryId, ...(consentId ? { consentId } : {}), consentGiven: true, revokedAt: null,
  retentionUntil: { gt: new Date() },
});
const portraitTypes = ["VALID_ID", "PWD_ID", "SENIOR_CITIZEN_ID"];
const portraitWhere = (beneficiaryId, documentId) => ({
  beneficiaryId, documentId, documentType: { in: portraitTypes },
  reviewStatus: { in: ["SUBMITTED","ACCEPTED"] },
});
const conflict = () => new AppError(409, "IDENTITY_REVIEW_CHANGED", "The identity or evidence changed. Refresh before continuing.");

export async function identityReviewEvidence(account) {
  const { beneficiaryId, identityDocumentId, identityConsentId, identityStatus } = account;
  if (!beneficiaryId || !identityDocumentId) return null;
  const [document, consent] = await Promise.all([
    prisma.beneficiaryDocument.findFirst({
      where: { beneficiaryId, documentId: identityDocumentId },
      select: { documentId: true, documentType: true, originalFileName: true, reviewStatus: true },
    }),
    identityStatus === "MATCHED" && identityConsentId ? prisma.biometricConsent.findFirst({
      where: activeConsent(beneficiaryId), select: { consentId: true },
    }) : null,
  ]);
  return {
    document,
    consentActive: Boolean(consent),
    canApprove: account.beneficiary?.status === "ACTIVE" && identityStatus === "MATCHED" && Boolean(consent)
      && document?.reviewStatus === "ACCEPTED" && portraitTypes.includes(document.documentType),
  };
}

export async function submitIdentity(session, { documentId, consentId }, selfie) {
  const { beneficiaryId, link } = session.account;
  if (!selfie) throw new AppError(400, "SELFIE_REQUIRED", "Take a live selfie.");
  if (link.identityStatus === "APPROVED") throw conflict();
  const evidence = portraitWhere(beneficiaryId, documentId);
  const [document, consent] = await Promise.all([
    prisma.beneficiaryDocument.findFirst({ where: evidence, select: { filePath: true, mimeType: true } }),
    prisma.biometricConsent.findFirst({ where: activeConsent(beneficiaryId, consentId), select: { consentId: true } }),
  ]);
  if (!consent) throw new AppError(409,"CONSENT_REQUIRED","Review and give consent before taking a selfie.");
  if (!document) throw new AppError(422,"ID_REQUIRED","Choose your current photo ID.");
  let matched = false;
  let note = null;
  let reason, band;
  let bytes;
  try {
    if (!["image/jpeg","image/png"].includes(document.mimeType)) throw new AppError(422,"ID_IMAGE_REQUIRED","Upload the portrait side of your ID as a JPEG or PNG.");
    bytes = await readFile(resolveBeneficiaryDocumentPath(document.filePath));
    const result = await compareIdentityPortrait({ buffer: bytes }, selfie);
    if (!result.livenessPassed || result.simulated) {
      throw new AppError(422, "BIOMETRIC_LIVENESS_FAILED", "A live face could not be verified. Face the camera yourself and try again.");
    }
    if (!result.matchPassed) throw identityMatchError(result.matchScore);
    matched = true;
  } catch (error) {
    if (error.code === "ENOENT") {
      reason = "ID_PORTRAIT_UNREADABLE";
      note = "The uploaded photo ID is unavailable. Contact staff.";
    } else if (error instanceof AppError) {
      reason = error.code;
      band = error.details?.band;
      note = error.statusCode >= 500 ? "The face service is unavailable. Try again later or contact staff." : error.message;
    } else throw error;
  } finally { bytes?.fill(0); }
  // The account is already linked by staff to an active record, so a live selfie that matches the photo ID
  // verifies the person at once: no second review by the Admin. A selfie that does not match is returned.
  const identityStatus = matched ? "APPROVED" : "CORRECTION";
  await prisma.$transaction(async tx => {
    await lockMobileSession(tx, session);
    if (!await tx.biometricConsent.findFirst({ where: activeConsent(beneficiaryId, consentId) })
      || !await tx.beneficiaryDocument.findFirst({ where: evidence })) throw conflict();
    if (matched && !await tx.beneficiary.findFirst({ where: { beneficiaryId, status: "ACTIVE" }, select: { beneficiaryId: true } })) throw conflict();
    const saved = await tx.mobileBeneficiaryAccount.updateMany({
      where: { accountId: link.accountId, beneficiaryId, status: "LINKED", revision: link.revision, identityStatus: { not: "APPROVED" } },
      data: { identityStatus, identityDocumentId: documentId, identityConsentId: consentId, identityNote: matched ? null : note, revision: { increment: 1 } },
    });
    if (saved.count !== 1) throw conflict();
    if (matched) {
      await tx.beneficiaryDocument.updateMany({ where: { ...evidence, reviewStatus: "SUBMITTED" },
        data: { reviewStatus: "ACCEPTED", reviewedAt: new Date(), reviewNotes: "Accepted automatically: the beneficiary's live selfie matched this photo ID." } });
    }
    await tx.auditLog.create({ data: { actorType: "BENEFICIARY", action: "MOBILE_IDENTITY_COMPARED", entityAffected: "MOBILE_ACCOUNT",
      recordId: link.accountId, details: { beneficiaryId, identityStatus, documentId, consentId, consentVersion: "id-selfie-v1",
        ...(matched ? { identityAutoApproved: true } : { reason, ...(band && { band }) }) } } });
  }, { isolationLevel: "Serializable" });
  if (matched) {
    await notifyBeneficiaries([{ beneficiaryId, type: "IDENTITY_APPROVED", key: `identity:${link.accountId}:selfie:${link.revision}` }]);
    publishBeneficiaryEvent(beneficiaryId, { type: "MOBILE_ACCOUNT_UPDATED" });
  }
  return { identityStatus, identityNote: note, ...(reason && { reason }), ...(band && { band }) };
}

export async function decideIdentity(accountId, userId, { decision, revision, note }) {
  const result = await prisma.$transaction(async tx => {
    const link = await tx.mobileBeneficiaryAccount.findUnique({ where: { accountId } });
    if (!link || link.status !== "LINKED" || link.revision !== revision || link.identityStatus !== "MATCHED") throw conflict();
    const { beneficiaryId, identityDocumentId, identityConsentId } = link;
    if (decision === "APPROVE") {
      const accepted = await tx.beneficiaryDocument.findFirst({ where: { ...portraitWhere(beneficiaryId, identityDocumentId), reviewStatus: "ACCEPTED" } });
      if (!accepted) throw new AppError(409,"ID_REVIEW_REQUIRED","Review and accept the matching photo ID in the beneficiary record first.");
      if (!identityConsentId || !await tx.biometricConsent.findFirst({ where: activeConsent(beneficiaryId) })) throw conflict();
      if (!await tx.beneficiary.findFirst({ where: { beneficiaryId, status: "ACTIVE" } })) throw conflict();
    }
    const identityStatus = decision === "APPROVE" ? "APPROVED" : "CORRECTION";
    const changed = await tx.mobileBeneficiaryAccount.updateMany({ where: { accountId, revision, identityStatus: "MATCHED" },
      data: { identityStatus, identityNote: note, revision: { increment: 1 } } });
    if (changed.count !== 1) throw conflict();
    await tx.auditLog.create({ data: { userId, action: "MOBILE_IDENTITY_REVIEWED", entityAffected: "MOBILE_ACCOUNT", recordId: accountId,
      details: { beneficiaryId, decision, note, documentId: identityDocumentId, consentId: identityConsentId, revision } } });
    return { beneficiaryId, identityStatus };
  }, { isolationLevel: "Serializable" });
  await notifyBeneficiaries([{
    beneficiaryId: result.beneficiaryId,
    type: result.identityStatus === "APPROVED" ? "IDENTITY_APPROVED" : "IDENTITY_RETURNED",
    key: `identity:${accountId}:${revision}`,
  }]);
  publishBeneficiaryEvent(result.beneficiaryId, { type: "MOBILE_ACCOUNT_UPDATED" });
  return { identityStatus: result.identityStatus };
}
