import { readFile } from "node:fs/promises";
import prisma from "../../lib/prisma.js";
import { AppError } from "../../utils/AppError.js";
import { compareIdentityPortrait } from "../biometrics/biometric.service.js";
import { saveBiometricEnrollment } from "../biometrics/biometricEnrollment.service.js";
import { resolveBeneficiaryDocumentPath } from "../documents/beneficiaryDocument.service.js";
import { lockMobileSession } from "./mobile.service.js";
import { getMobileBiometrics, selfEnrollmentAvailability } from "./mobileBiometrics.service.js";

const portraitTypes = ["VALID_ID", "PWD_ID", "SENIOR_CITIZEN_ID"];

/**
 * The beneficiary registers (or renews) their face from the app. It is the same profile staff would create, so the
 * facilitator's face check at claiming matches it. Only after the Admin approved the identity, with a real face
 * service, an active consent, a live face, and a selfie that matches the accepted photo ID the Admin approved.
 */
export async function enrollMobileFace(session, { consentId }, selfie, { ipAddress, reenroll }) {
  const { account } = session;
  if (!selfie) throw new AppError(400, "SELFIE_REQUIRED", "Take a live selfie.");
  const availability = selfEnrollmentAvailability(account);
  if (!availability.available) {
    const messages = {
      REAL_FACE_SERVICE_REQUIRED: "Face registration needs the live face service. Ask your barangay facilitator to register your face.",
      LINK_REQUIRED: "Your barangay must link your account to its beneficiary record first.",
      BENEFICIARY_NOT_ACTIVE: "Your beneficiary record is not active. Contact your barangay office.",
      IDENTITY_APPROVAL_REQUIRED: "Register your face after the Admin approves your identity.",
    };
    throw new AppError(availability.reason === "REAL_FACE_SERVICE_REQUIRED" ? 503 : 409, availability.reason, messages[availability.reason]);
  }
  const { beneficiaryId, link } = account;
  // Anti-impersonation: the face must match the photo ID the Admin already accepted for this record.
  const acceptedPhotoId = {
    where: { beneficiaryId, documentId: link.identityDocumentId, documentType: { in: portraitTypes }, reviewStatus: "ACCEPTED" },
    select: { filePath: true, mimeType: true },
  };
  const document = link.identityDocumentId ? await prisma.beneficiaryDocument.findFirst(acceptedPhotoId) : null;
  if (!document || !["image/jpeg", "image/png"].includes(document.mimeType)) {
    throw new AppError(409, "ACCEPTED_PHOTO_ID_REQUIRED", "Your accepted photo ID is needed to register your face. Contact your barangay office.");
  }
  const enrollment = await saveBiometricEnrollment({
    beneficiaryId,
    consentId,
    file: selfie,
    requireExistingProfile: reenroll,
    actor: { beneficiaryId },
    ipAddress,
    validateInTransaction: async (tx) => {
      const current = await lockMobileSession(tx, session);
      const currentDocument = await tx.beneficiaryDocument.findFirst(acceptedPhotoId);
      if (current.beneficiaryId !== beneficiaryId || current.link?.beneficiary?.status !== "ACTIVE"
        || current.link.identityStatus !== "APPROVED" || current.link.identityDocumentId !== link.identityDocumentId
        || currentDocument?.filePath !== document.filePath || currentDocument?.mimeType !== document.mimeType) {
        throw new AppError(409, "IDENTITY_REVIEW_CHANGED", "Your approved identity changed. Check your identity status before registering your face.");
      }
    },
    beforeSave: async () => {
      let bytes;
      try {
        bytes = await readFile(resolveBeneficiaryDocumentPath(document.filePath));
        const result = await compareIdentityPortrait({ buffer: bytes }, selfie);
        if (!(result.livenessPassed && result.matchPassed && !result.simulated)) {
          throw new AppError(422, "FACE_ID_MISMATCH",
            "Your face did not match the photo on your approved ID. Retake the selfie in good light, or ask your barangay facilitator to register your face.");
        }
      } catch (error) {
        if (error.code === "ENOENT") throw new AppError(409, "ACCEPTED_PHOTO_ID_REQUIRED", "Your accepted photo ID is unavailable. Contact your barangay office.");
        throw error;
      } finally { bytes?.fill(0); }
    },
  });
  return {
    biometrics: await getMobileBiometrics(session),
    duplicateReview: enrollment.duplicateCase ? { required: true, status: enrollment.duplicateCase.status } : { required: false },
  };
}
