import prisma from "../../lib/prisma.js";
import { env } from "../../config/env.js";
import { AppError } from "../../utils/AppError.js";
import { staffFaceResetAction } from "../mobile/mobileFaceEvidence.service.js";
import {
  acquireBiometricEnrollmentLock,
  biometricProfileInternalSelect,
  duplicateScanWhere,
  encryptBiometricTemplate,
  findBiometricDuplicateMatch,
  processBiometricEnrollment,
} from "./biometric.service.js";

const consentSelect = {
  consentId: true,
  beneficiaryId: true,
  consentGiven: true,
  consentVersion: true,
  consentedAt: true,
  revokedAt: true,
  retentionUntil: true,
};

export async function activeBiometricConsentOrThrow(beneficiaryId, consentId, database = prisma) {
  const consent = await database.biometricConsent.findFirst({
    where: {
      beneficiaryId,
      ...(consentId ? { consentId } : {}),
      consentGiven: true,
      revokedAt: null,
      retentionUntil: { gt: new Date() },
    },
    select: consentSelect,
    orderBy: { consentedAt: "desc" },
  });
  if (!consent) {
    throw new AppError(
      409,
      "ACTIVE_BIOMETRIC_CONSENT_REQUIRED",
      "A current, unrevoked biometric consent is required before enrollment.",
    );
  }
  return consent;
}

// The caller holds the enrollment lock when saving a processed capture.
export async function recordBiometricEnrollment(tx, { beneficiaryId, consentId, requireExistingProfile = false, actor, ipAddress, processing,
  source = actor.userId ? "STAFF" : "MOBILE" }) {
  const audit = actor.userId ? { userId: actor.userId } : { actorType: "BENEFICIARY" };
  const selfEnrolled = !actor.userId;
  const now = new Date();
  const currentConsent = await activeBiometricConsentOrThrow(beneficiaryId, consentId, tx);
  const existing = await tx.biometricData.findUnique({
    where: { beneficiaryId },
    select: { biometricId: true, dataStatus: true },
  });
  if (requireExistingProfile && !existing) {
    throw new AppError(404, "BIOMETRIC_PROFILE_NOT_FOUND", "No biometric profile exists to re-enroll.");
  }
  if (!requireExistingProfile && existing) {
    throw new AppError(409, "BIOMETRIC_PROFILE_ALREADY_EXISTS", "Use the re-enrollment endpoint to replace an existing profile.");
  }
  if (["PENDING_DUPLICATE_REVIEW", "DUPLICATE_BLOCKED"].includes(existing?.dataStatus)) {
    throw new AppError(
      409,
      "BIOMETRIC_DUPLICATE_REVIEW_UNRESOLVED",
      "This biometric profile has an unresolved duplicate decision and cannot be replaced.",
    );
  }

  const comparisonProfiles = await tx.biometricData.findMany({
    where: duplicateScanWhere(beneficiaryId, processing.model, now),
    select: { biometricId: true, beneficiaryId: true, consentId: true, faceEmbedding: true },
  });
  const duplicate = findBiometricDuplicateMatch(processing.embedding, comparisonProfiles);
  const profileData = {
    enrolledById: actor.userId ?? null,
    selfEnrolled,
    consentId: currentConsent.consentId,
    faceEmbedding: encryptBiometricTemplate(processing.embedding, beneficiaryId, currentConsent.consentId),
    insightfaceModel: processing.model,
    dataStatus: duplicate ? "PENDING_DUPLICATE_REVIEW" : "ACTIVE",
    livenessScore: processing.livenessScore,
    livenessPassed: true,
    verificationCount: 0,
    lastVerifiedAt: null,
  };
  const profile = existing
    ? await tx.biometricData.update({ where: { biometricId: existing.biometricId }, data: profileData, select: { biometricId: true } })
    : await tx.biometricData.create({ data: { beneficiaryId, ...profileData }, select: { biometricId: true } });
  const duplicateCase = duplicate
    ? await tx.biometricDuplicateCase.create({
        data: {
          candidateBeneficiaryId: beneficiaryId,
          matchedBeneficiaryId: duplicate.profile.beneficiaryId,
          candidateBiometricId: profile.biometricId,
          matchedBiometricId: duplicate.profile.biometricId,
          matchScore: duplicate.matchScore,
          matchThreshold: env.biometricMatchThreshold,
          detectedAt: now,
        },
        select: { duplicateCaseId: true, status: true, detectedAt: true },
      })
    : null;
  await tx.auditLog.create({
    data: {
      ...audit,
      action: duplicate
        ? "BIOMETRIC_POSSIBLE_DUPLICATE_FLAGGED"
        : existing ? "BIOMETRIC_PROFILE_REENROLLED" : "BIOMETRIC_PROFILE_ENROLLED",
      entityAffected: duplicate ? "BIOMETRIC_DUPLICATE_CASE" : "BIOMETRIC_DATA",
      recordId: duplicateCase?.duplicateCaseId ?? profile.biometricId,
      ipAddress,
      details: {
        beneficiaryId,
        consentId: currentConsent.consentId,
        biometricId: profile.biometricId,
        possibleDuplicate: Boolean(duplicate),
        model: processing.model,
        processor: processing.processor,
        livenessPassed: true,
        rawCaptureStored: false,
        templateEncrypted: true,
        selfEnrolled,
        enrollmentSource: source,
      },
    },
  });
  if (actor.userId && !duplicate && !processing.simulated) {
    await tx.auditLog.create({ data: { ...audit, action: staffFaceResetAction, entityAffected: "BENEFICIARY", recordId: beneficiaryId, ipAddress } });
  }
  return { biometricId: profile.biometricId, duplicateCase };
}

/**
 * Saves a face profile for one beneficiary, the same way for staff and for the beneficiary's own phone, so face
 * verification at claiming matches the one profile whoever captured it. The capture is checked for liveness by the
 * configured processor, compared with every other active profile for duplicates, stored only as an encrypted template,
 * and audited. `actor` is `{ userId }` for staff or `{ beneficiaryId }` for the beneficiary (self-enrollment).
 * `beforeSave(processing)` may refuse the capture after processing (for example an ID-portrait mismatch).
 */
export async function saveBiometricEnrollment({ beneficiaryId, consentId, file, requireExistingProfile, actor, ipAddress, beforeSave, validateInTransaction }) {
  const audit = actor.userId ? { userId: actor.userId } : { actorType: "BENEFICIARY" };
  const selfEnrolled = !actor.userId;
  const consent = await activeBiometricConsentOrThrow(beneficiaryId, consentId);
  let processing;
  try {
    processing = await processBiometricEnrollment(file);
  } catch (error) {
    await prisma.auditLog.create({
      data: {
        ...audit,
        action: "BIOMETRIC_ENROLLMENT_REJECTED",
        entityAffected: "BENEFICIARY",
        recordId: beneficiaryId,
        ipAddress,
        details: { reason: error.code ?? "PROCESSOR_ERROR", processor: env.biometricProcessorMode, rawCaptureStored: false, selfEnrolled },
      },
    });
    throw error;
  }
  try {
    if (!processing.livenessPassed) {
      await prisma.auditLog.create({
        data: {
          ...audit,
          action: "BIOMETRIC_ENROLLMENT_REJECTED",
          entityAffected: "BENEFICIARY",
          recordId: beneficiaryId,
          ipAddress,
          details: {
            reason: "LIVENESS_FAILED",
            livenessScore: processing.livenessScore.toFixed(4),
            processor: processing.processor,
            rawCaptureStored: false,
            selfEnrolled,
          },
        },
      });
      throw new AppError(422, "BIOMETRIC_LIVENESS_FAILED", "Biometric enrollment failed liveness verification.");
    }
    if (beforeSave) {
      try {
        await beforeSave(processing);
      } catch (error) {
        await prisma.auditLog.create({
          data: {
            ...audit,
            action: "BIOMETRIC_ENROLLMENT_REJECTED",
            entityAffected: "BENEFICIARY",
            recordId: beneficiaryId,
            ipAddress,
            details: { reason: error.code ?? "PRECHECK_FAILED", processor: processing.processor, rawCaptureStored: false, selfEnrolled },
          },
        });
        throw error;
      }
    }

    let enrollment;
    try {
      enrollment = await prisma.$transaction(async (tx) => {
        await validateInTransaction?.(tx);
        await acquireBiometricEnrollmentLock(tx);
        return recordBiometricEnrollment(tx, { beneficiaryId, consentId: consent.consentId, requireExistingProfile, actor, ipAddress, processing });
      }, { isolationLevel: "Serializable" });
    } catch (error) {
      if (["P2034", "P2002"].includes(error.code)) {
        throw new AppError(
          409,
          "BIOMETRIC_ENROLLMENT_CONCURRENT_CHANGE",
          "Another biometric enrollment completed at the same time. Capture again so duplicate detection can use the latest profiles.",
        );
      }
      throw error;
    }
    const profile = await prisma.biometricData.findUniqueOrThrow({
      where: { biometricId: enrollment.biometricId },
      select: biometricProfileInternalSelect,
    });
    return { profile, duplicateCase: enrollment.duplicateCase };
  } finally {
    processing.embedding?.fill(0);
  }
}
