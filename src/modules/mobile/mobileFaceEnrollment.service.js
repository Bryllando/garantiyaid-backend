import { readFile } from "node:fs/promises";
import prisma from "../../lib/prisma.js";
import { env } from "../../config/env.js";
import { AppError } from "../../utils/AppError.js";
import { cosineSimilarity, decryptBiometricTemplate, matchEnrollmentToIdentityPortrait } from "../biometrics/biometric.service.js";
import { activeBiometricConsentOrThrow, saveBiometricEnrollment } from "../biometrics/biometricEnrollment.service.js";
import { resolveBeneficiaryDocumentPath } from "../documents/beneficiaryDocument.service.js";
import { lockMobileSession } from "./mobile.service.js";
import { getMobileBiometrics } from "./mobileBiometrics.service.js";
import { beginMobileFaceAttempt, finishMobileFaceAttempt, mobileFaceAccess, mobileFaceProfileSelect, staffEnrollmentRequired } from "./mobileFaceEvidence.service.js";

const portraitTypes = ["VALID_ID", "PWD_ID", "SENIOR_CITIZEN_ID"];
const portraitWhere = (beneficiaryId, documentId) => ({ beneficiaryId, documentId, documentType: { in: portraitTypes },
  reviewStatus: "ACCEPTED", mimeType: { in: ["image/jpeg", "image/png"] } });
const profileSnapshot = (database, beneficiaryId) => database.biometricData.findUnique({
  where: { beneficiaryId }, select: { ...mobileFaceProfileSelect, faceEmbedding: true },
});
const portraitSnapshot = (database, where) => database.beneficiaryDocument.findFirst({ where, select: { filePath: true, checksum: true } });
const portraitUnreadable = () => new AppError(422, "ID_PORTRAIT_UNREADABLE", "The photo on your approved ID cannot be read. Your barangay office can register your face.");
const reviewChanged = () => new AppError(409, "IDENTITY_REVIEW_CHANGED", "Your approved identity or pickup face changed. Refresh before continuing.");

export async function enrollMobileFace(session, { consentId }, selfie, { ipAddress, reenroll }) {
  if (!selfie) throw new AppError(400, "SELFIE_REQUIRED", "Take a live selfie.");
  const { account } = session;
  const { beneficiaryId, link } = account;
  const profile = beneficiaryId ? await profileSnapshot(prisma, beneficiaryId) : null;
  const access = await mobileFaceAccess(account, profile);
  if (!access.source) {
    const messages = {
      REAL_FACE_SERVICE_REQUIRED: "Face registration needs the live face service.",
      LINK_REQUIRED: "Your barangay must link your account to its beneficiary record first.",
      BENEFICIARY_NOT_ACTIVE: "Your beneficiary record is not active. Contact your barangay office.",
      IDENTITY_APPROVAL_REQUIRED: "Register your face after staff approve your identity.",
      BIOMETRIC_DUPLICATE_REVIEW_UNRESOLVED: "Your pickup face is still under duplicate review.",
    };
    if (!messages[access.reason]) throw staffEnrollmentRequired();
    throw new AppError(access.reason === "REAL_FACE_SERVICE_REQUIRED" ? 503 : 409, access.reason, messages[access.reason]);
  }
  if (reenroll && !profile) throw new AppError(404, "BIOMETRIC_PROFILE_NOT_FOUND", "No biometric profile exists to re-enroll.");
  if (!reenroll && profile) throw new AppError(409, "BIOMETRIC_PROFILE_ALREADY_EXISTS", "Use the re-enrollment endpoint to replace an existing profile.");
  if (reenroll && access.source !== "PICKUP_PROFILE") throw staffEnrollmentRequired();

  const consent = await activeBiometricConsentOrThrow(beneficiaryId, consentId);
  await beginMobileFaceAttempt(session, beneficiaryId);
  let enrollment;
  try {
    const where = access.source === "PHOTO_ID" ? portraitWhere(beneficiaryId, link.identityDocumentId) : null;
    const document = where && await portraitSnapshot(prisma, where);
    if (where && !document) throw portraitUnreadable();
    enrollment = await saveBiometricEnrollment({
      beneficiaryId, consentId: consent.consentId, file: selfie, requireExistingProfile: reenroll, actor: { beneficiaryId }, ipAddress,
      validateInTransaction: async tx => {
        const current = await lockMobileSession(tx, session);
        if (current.beneficiaryId !== beneficiaryId || current.link.accountId !== link.accountId
          || current.link.beneficiary?.status !== "ACTIVE" || current.link.identityStatus !== "APPROVED"
          || current.link.identityDocumentId !== link.identityDocumentId) throw reviewChanged();
        if (where) {
          const currentDocument = await portraitSnapshot(tx, where);
          if (currentDocument?.filePath !== document.filePath || currentDocument?.checksum !== document.checksum
            || (await mobileFaceAccess(current, null, tx)).source !== "PHOTO_ID") throw reviewChanged();
        } else {
          const currentProfile = await profileSnapshot(tx, beneficiaryId);
          if (currentProfile?.biometricId !== profile.biometricId || currentProfile.consentId !== consent.consentId
            || !Buffer.from(profile.faceEmbedding).equals(currentProfile.faceEmbedding)
            || (await mobileFaceAccess(current, currentProfile, tx)).source !== "PICKUP_PROFILE") throw reviewChanged();
        }
      },
      beforeSave: async ({ embedding }) => {
        if (where) {
          let bytes;
          try {
            bytes = await readFile(resolveBeneficiaryDocumentPath(document.filePath));
            await matchEnrollmentToIdentityPortrait({ buffer: bytes }, embedding);
          } catch (error) {
            if (error.code === "ENOENT") throw portraitUnreadable();
            throw error;
          } finally { bytes?.fill(0); }
        } else {
          const reference = decryptBiometricTemplate(profile.faceEmbedding, beneficiaryId, profile.consentId);
          try {
            if (cosineSimilarity(embedding, reference) < env.biometricMatchThreshold) {
              throw new AppError(422, "FACE_PROFILE_MISMATCH", "Your face did not match your enrolled pickup face.");
            }
          } finally { reference.fill(0); }
        }
      },
    });
  } catch (error) {
    await finishMobileFaceAttempt(beneficiaryId, "FAILED", error);
    throw error;
  }
  await finishMobileFaceAttempt(beneficiaryId, enrollment.duplicateCase ? "PENDING_DUPLICATE_REVIEW" : "ENROLLED");
  return {
    biometrics: await getMobileBiometrics(session),
    duplicateReview: enrollment.duplicateCase ? { required: true, status: enrollment.duplicateCase.status } : { required: false },
  };
}
