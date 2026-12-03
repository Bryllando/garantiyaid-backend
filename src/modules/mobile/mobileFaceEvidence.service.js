import prisma from "../../lib/prisma.js";
import { env } from "../../config/env.js";
import { AppError } from "../../utils/AppError.js";
import { biometricProfileStatus } from "../biometrics/biometric.service.js";
import { lockMobileSession } from "./mobile.service.js";

const day = 86_400_000;
const attemptLimit = 5;
const started = "MOBILE_FACE_ENROLLMENT_STARTED";
const failed = "MOBILE_FACE_ENROLLMENT_FAILED";
const completed = "MOBILE_FACE_ENROLLMENT_COMPLETED";
export const staffFaceResetAction = "MOBILE_FACE_ENROLLMENT_STAFF_RESET";
const staffRequired = "STAFF_ENROLLMENT_REQUIRED";
const attemptScope = beneficiaryId => ({ entityAffected: "BENEFICIARY", recordId: beneficiaryId });
const latestFirst = [{ createdAt: "desc" }, { auditId: "desc" }];
const countsTowardLimit = new Set(["BIOMETRIC_LIVENESS_FAILED", "BIOMETRIC_CAPTURE_REJECTED", "BIOMETRIC_FACE_COUNT_INVALID",
  "ID_PORTRAIT_UNREADABLE", "FACE_ID_MISMATCH", "FACE_PROFILE_MISMATCH"]);
const attemptSelect = { createdAt: true, action: true, details: true };
export const mobileFaceProfileSelect = { biometricId: true, consentId: true, dataStatus: true, insightfaceModel: true, livenessPassed: true,
  consent: { select: { consentGiven: true, revokedAt: true, retentionUntil: true } } };
export const mobileFaceStatusSelect = { ...mobileFaceProfileSelect, selfEnrolled: true, createdAt: true, lastVerifiedAt: true,
  candidateDuplicateCases: { orderBy: { createdAt: "desc" }, take: 1, select: { duplicateCaseId: true } } };
const liveProfile = profile => biometricProfileStatus(profile) === "ENROLLED" && profile?.insightfaceModel === "ArcFace" && profile.livenessPassed;

export async function pickupFaceEnrollment(profile, accountId, database = prisma) {
  if (!profile) return { source: null, recordedAt: null };
  const [enrollment, registration] = await Promise.all([
    database.auditLog.findFirst({ where: { OR: [
      { entityAffected: "BIOMETRIC_DATA", recordId: profile.biometricId,
        action: { in: ["BIOMETRIC_PROFILE_ENROLLED", "BIOMETRIC_PROFILE_REENROLLED"] } },
      ...profile.candidateDuplicateCases.map(({ duplicateCaseId }) => ({
        entityAffected: "BIOMETRIC_DUPLICATE_CASE", recordId: duplicateCaseId, action: "BIOMETRIC_POSSIBLE_DUPLICATE_FLAGGED",
      })),
    ] }, orderBy: latestFirst, select: attemptSelect }),
    accountId && profile.selfEnrolled ? database.auditLog.findFirst({
      where: { action: "MOBILE_ACCOUNT_LINKED", entityAffected: "MOBILE_ACCOUNT", recordId: accountId,
        OR: ["ENROLLED", "PENDING_DUPLICATE_REVIEW"].map(result => ({ details: { path: ["pickupFaceStatus"], equals: result } })) },
      orderBy: latestFirst, select: { createdAt: true },
    }) : null,
  ]);
  // Older enrollments only recorded the registration source on the linked account.
  const fromRegistration = registration && enrollment && enrollment.action !== "BIOMETRIC_PROFILE_REENROLLED"
    && enrollment.createdAt <= registration.createdAt;
  const source = enrollment?.details.enrollmentSource ?? (profile.selfEnrolled ? (fromRegistration ? "REGISTRATION" : "MOBILE") : "STAFF");
  return { source, recordedAt: enrollment?.createdAt ?? profile.createdAt };
}

export async function readMobileFaceAttempts(beneficiaryId, database = prisma) {
  const now = new Date();
  const scope = attemptScope(beneficiaryId);
  const [last, reset, failedAttempts24h] = await Promise.all([
    database.auditLog.findFirst({ where: { ...scope, action: { in: [failed, completed] } }, orderBy: latestFirst, select: attemptSelect }),
    database.auditLog.findFirst({ where: { ...scope, action: staffFaceResetAction }, orderBy: latestFirst, select: { createdAt: true } }),
    database.auditLog.count({ where: { ...scope, action: failed, createdAt: { gte: new Date(+now - day) } } }),
  ]);
  const counted = await database.auditLog.findMany({ where: { ...scope, action: failed,
    ...(reset && { createdAt: { gt: reset.createdAt } }),
    details: { path: ["countsTowardLimit"], equals: true },
  }, orderBy: latestFirst, take: attemptLimit, select: attemptSelect });
  return {
    lastMobileAttempt: last ? { at: last.createdAt, result: last.action === failed ? "FAILED" : last.details.result,
      reason: last.details.reason ?? null } : null,
    failedAttempts24h,
    attemptsLocked: counted.length === attemptLimit && +counted[0].createdAt - +counted.at(-1).createdAt <= day,
    unreadablePortrait: counted.some(event => event.details.reason === "ID_PORTRAIT_UNREADABLE"),
  };
}

async function hasMatchedId(account, database) {
  const { beneficiaryId, link } = account;
  const documentId = link.identityDocumentId;
  if (!documentId) return false;
  const evidence = await database.auditLog.findFirst({ where: {
    entityAffected: "MOBILE_ACCOUNT", recordId: link.accountId,
    AND: [{ details: { path: ["beneficiaryId"], equals: beneficiaryId } }],
    OR: [
      { action: { in: ["MOBILE_ACCOUNT_LINKED", "MOBILE_IDENTITY_APPROVED_FROM_LINK"] }, details: { path: ["identityDocumentId"], equals: documentId } },
      { action: "MOBILE_IDENTITY_COMPARED", details: { path: ["documentId"], equals: documentId } },
    ],
  }, orderBy: latestFirst, select: attemptSelect });
  if (evidence?.action === "MOBILE_IDENTITY_COMPARED") return ["MATCHED", "APPROVED"].includes(evidence.details.identityStatus);
  if (evidence?.action === "MOBILE_IDENTITY_APPROVED_FROM_LINK") return evidence.details.identityCheck === "FACE_MATCHED";
  return evidence?.details.faceCheckSource === "PHOTO_ID";
}

export async function mobileFaceAccess(account, profile, database = prisma, attemptStatus) {
  if (env.biometricProcessorMode !== "REMOTE") return { reason: "REAL_FACE_SERVICE_REQUIRED" };
  if (!account?.beneficiaryId || account.link?.status !== "LINKED") return { reason: "LINK_REQUIRED" };
  if (account.link.beneficiary?.status !== "ACTIVE") return { reason: "BENEFICIARY_NOT_ACTIVE" };
  if (account.link.identityStatus !== "APPROVED") return { reason: "IDENTITY_APPROVAL_REQUIRED" };
  const attempts = attemptStatus ?? await readMobileFaceAttempts(account.beneficiaryId, database);
  if (["PENDING_DUPLICATE_REVIEW", "DUPLICATE_BLOCKED"].includes(profile?.dataStatus)) {
    return { reason: "BIOMETRIC_DUPLICATE_REVIEW_UNRESOLVED" };
  }
  if (attempts.attemptsLocked) return { reason: staffRequired };
  if (liveProfile(profile)) return { source: "PICKUP_PROFILE" };
  if (attempts.unreadablePortrait || !await hasMatchedId(account, database)) return { reason: staffRequired };
  return { source: "PHOTO_ID" };
}

export async function beginMobileFaceAttempt(session, beneficiaryId) {
  // Serialize start events across devices and API instances without holding a database lock during face processing.
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"mobile-face:" + beneficiaryId}))`;
    const account = await lockMobileSession(tx, session);
    if (account.beneficiaryId !== beneficiaryId || account.link.accountId !== session.account.link.accountId) {
      throw new AppError(409, "IDENTITY_REVIEW_CHANGED", "Your linked record changed. Refresh before continuing.");
    }
    if ((await readMobileFaceAttempts(beneficiaryId, tx)).attemptsLocked) throw staffEnrollmentRequired();
    const last = await tx.auditLog.findFirst({ where: { ...attemptScope(beneficiaryId), action: { in: [started, failed, completed] } },
      orderBy: latestFirst, select: attemptSelect });
    const leaseMs = env.biometricRequestTimeoutMs * 2 + 10_000;
    if (last?.action === started && +last.createdAt + leaseMs > Date.now()) {
      throw new AppError(409, "FACE_ENROLLMENT_IN_PROGRESS", "A face check is already running. Wait and refresh.");
    }
    await tx.auditLog.create({ data: { ...attemptScope(beneficiaryId), actorType: "BENEFICIARY", action: started } });
  });
}

export async function finishMobileFaceAttempt(beneficiaryId, result, error) {
  const reason = error?.code ?? (error ? "FACE_ENROLLMENT_ERROR" : null);
  await prisma.auditLog.create({ data: { ...attemptScope(beneficiaryId), actorType: "BENEFICIARY",
    action: error ? failed : completed, details: { at: new Date().toISOString(), result, reason,
      ...(error && { band: error.details?.band ?? null, countsTowardLimit: countsTowardLimit.has(reason) }) } } });
}

export const staffEnrollmentRequired = () => new AppError(409, staffRequired, "Register your face at your barangay office.");
