import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import prisma from "../../lib/prisma.js";
import { encryptImportHandoff, decryptImportHandoff } from "../../lib/importEncryption.js";
import { AppError } from "../../utils/AppError.js";
import { idempotencyRequestHash } from "../../utils/idempotency.js";
import { createBeneficiarySchema } from "../beneficiaries/beneficiary.schemas.js";
import { assertNoPotentialDuplicateBeneficiary, ensureActiveBarangay } from "../beneficiaries/beneficiary.service.js";
import { beneficiaryAccessScope } from "../beneficiaries/beneficiary.policy.js";
import { createBurialSchema } from "../burial/burial.schemas.js";
import { assertBurialActionRole, assertBurialTransition, getBurial } from "../burial/burial.service.js";
import { acquireBiometricEnrollmentLock, biometricProfileInternalSelect, biometricProfileStatus, compareIdentityPortrait, consentEffectiveStatus, decryptBiometricTemplate, processBiometricVerification } from "../biometrics/biometric.service.js";
import { recordBiometricEnrollment } from "../biometrics/biometricEnrollment.service.js";
import { prepareUploadedDocument, removeUploadedFile } from "../documents/beneficiaryDocument.controller.js";
import { detectAllowedDocumentMimeType } from "../documents/beneficiaryDocument.file.js";
import { beneficiaryDocumentMetadataSchema } from "../documents/beneficiaryDocument.schemas.js";
import { resolveBeneficiaryDocumentPath } from "../documents/beneficiaryDocument.service.js";
import { createStaffNotification, publishStaffNotificationCreated } from "../staffNotifications/staffNotification.service.js";
import { assertMobileBeneficiaryAccess, DELETED_MOBILE_LOGIN_ISSUER, lockMobileSession } from "./mobile.service.js";
import { getMobileApplicationProgram, submitBeneficiaryEnrollment } from "./mobileEnrollment.service.js";
import { registrationIntakeDetails } from "./mobileContact.js";
import { mobileBiometricPolicy } from "./mobileBiometrics.service.js";
import { burialTrackingSelect, letterAvailable } from "../burial/burialApplicant.service.js";
import {
  canApproveProfileChange, changesIdentity, checkProfileChangeSubmission, countOpenPickups, profileChangeApproval,
  profileChangeDetailsSchema, profileChangeKind, profileChangeScope, profileValues,
} from "./profileChange.service.js";

const day = 24 * 60 * 60 * 1000;
const imageTypes = ["image/jpeg", "image/png"];
const photoIdTypes = ["VALID_ID", "PWD_ID", "SENIOR_CITIZEN_ID"];
const context = intakeId => `mobile-intake-selfie:${intakeId}`;
const conflict = () => new AppError(409, "MOBILE_INTAKE_CHANGED", "This submission changed. Refresh it before continuing.");
const documents = z.array(beneficiaryDocumentMetadataSchema).min(1).max(6);
const revision = z.int().positive();
const burialDetails = createBurialSchema.pick({ deceasedName: true, deathDate: true, relationship: true, purpose: true });
const receiptOffice = createBurialSchema.pick({ receivingOffice: true, receivingAddress: true, sendingOffice: true, signatoryName: true, signatoryPosition: true });
const intakeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("REGISTRATION"), revision: revision.optional(), details: createBeneficiarySchema,
    programId: z.uuid().optional(), documents, photoIdIndex: z.int().min(0).max(5), consentVersion: z.literal("mobile-intake-selfie-v1"), consentGiven: z.literal(true),
    pickupFace: z.object({ consentGiven: z.boolean(), consentVersion: z.literal(mobileBiometricPolicy().version) }).strict().optional(),
  }).strict(),
  z.object({ kind: z.literal("BURIAL"), intakeId: z.uuid(), revision: revision.optional(), details: burialDetails, documents }).strict(),
  z.object({ kind: z.literal(profileChangeKind), intakeId: z.uuid(), revision: revision.optional(), details: profileChangeDetailsSchema,
    documents: z.array(beneficiaryDocumentMetadataSchema).max(6) }).strict(),
]);
export const intakeCorrectionSchema = z.object({ note: z.string().trim().min(5).max(2000), targets: z.array(z.string().trim().min(1).max(100)).max(20).default([]) }).strict();
export const burialIntakeDecisionSchema = z.discriminatedUnion("decision", [
  intakeCorrectionSchema.extend({ decision: z.literal("RETURN"), revision }),
  z.object({ decision: z.literal("CREATE"), revision, office: receiptOffice }).strict(),
  z.object({ decision: z.literal("ATTACH"), revision, referralId: z.uuid(), referralVersion: revision }).strict(),
]);

export const intakeDetailsSelect = {
  intakeId: true, kind: true, status: true, revision: true, details: true, files: true,
  faceCheck: true, correction: true, selfieExpiresAt: true, submittedAt: true, referralId: true,
};
export function intakeToResponse(intake, forStaff = false) {
  const { files, faceCheck, selfieExpiresAt, ...details } = intake;
  return { ...details, files: files.map(({ fileId, documentType, documentName, originalFileName, mimeType, isPhotoId }) => ({ fileId, documentType, documentName, originalFileName, mimeType, isPhotoId })),
    faceCheck: faceCheck && { result: faceCheck.result, source: faceCheck.source, ...(forStaff ? { beneficiaryId: faceCheck.beneficiaryId, failureReason: faceCheck.failureReason } : {}) },
    selfieExpiresAt: forStaff && selfieExpiresAt && selfieExpiresAt > new Date() ? selfieExpiresAt : null };
}

export async function listOwnedIntakes(session) {
  const intakes = await prisma.mobileIntake.findMany({ where: { accountId: session.account.link.accountId },
    select: intakeDetailsSelect, orderBy: { submittedAt: "desc" }, take: 50 });
  const ids = intakes.flatMap(intake => intake.kind === "BURIAL" && intake.referralId ? [intake.referralId] : []);
  const beneficiaryId = session.account.beneficiaryId;
  const referrals = beneficiaryId && ids.length ? await prisma.burialReferral.findMany({
    where: { beneficiaryId, referralId: { in: ids } }, select: burialTrackingSelect,
  }) : [];
  const byId = new Map(referrals.map(referral => [referral.referralId, {
    referralId: referral.referralId, status: referral.status, letterAvailable: letterAvailable(referral),
  }]));
  return intakes.map(intake => ({
    ...intakeToResponse(intake),
    ...(intake.kind === "REGISTRATION" && { details: registrationIntakeDetails(intake.details, session.account) }),
    ...(intake.kind === "BURIAL" && { referral: byId.get(intake.referralId) ?? null }),
  }));
}

export async function submitMobileIntake(session, raw, uploads) {
  const documentsUploaded = uploads?.documents ?? [];
  const selfieFile = uploads?.selfie?.[0];
  let retained = false, previousFiles = [];
  try {
    let parsed;
    try { parsed = intakeSchema.safeParse(JSON.parse(raw)); } catch { /* Invalid multipart metadata. */ }
    if (!parsed?.success) throw new AppError(400, "INVALID_MOBILE_SUBMISSION", "Fill in the required submission details and consent before sending.", {
      fields: parsed?.error.issues.map(issue => ({ field: issue.path.join("."), message: issue.message })) ?? [],
    });
    const input = parsed.data;
    const registration = input.kind === "REGISTRATION";
    const profileChange = input.kind === profileChangeKind;
    if (documentsUploaded.length !== input.documents.length || Boolean(selfieFile) !== registration) {
      throw new AppError(400, "INCOMPLETE_MOBILE_SUBMISSION", "Attach each listed document and a live selfie for registration.");
    }
    const accountId = session.account.link.accountId;
    const intakeId = registration ? accountId : input.intakeId;
    const files = [];
    for (const [index, file] of documentsUploaded.entries()) {
      const metadata = await prepareUploadedDocument({ file, body: input.documents[index] });
      files.push({ ...metadata, fileId: randomUUID(), isPhotoId: registration && input.photoIdIndex === index });
    }
    const submissionDetails = JSON.parse(JSON.stringify(input.details));
    let selfie, selfieExpiresAt, faceCheck;
    let selfieHash;
    if (registration) {
      if (input.pickupFace) submissionDetails.pickupFace = input.pickupFace;
      const id = files.find(file => file.isPhotoId);
      if (!photoIdTypes.includes(id?.documentType) || !imageTypes.includes(id?.mimeType)) {
        throw new AppError(400, "ID_IMAGE_REQUIRED", "Choose a JPEG or PNG image of the portrait side of your photo ID.");
      }
      const buffer = await readFile(selfieFile.path);
      try {
        const mimeType = detectAllowedDocumentMimeType(buffer);
        if (!imageTypes.includes(mimeType)) throw new AppError(400, "INVALID_SELFIE", "Capture a JPEG or PNG selfie.");
        selfie = encryptImportHandoff({ mimeType, data: buffer.toString("base64") }, context(intakeId));
        selfieHash = createHash("sha256").update(buffer).digest("hex");
        selfieExpiresAt = new Date(Date.now() + day);
        faceCheck = { result: "NOT_CHECKED", source: "PHOTO_ID" };
      } finally { buffer.fill(0); }
    }
    const fingerprintFor = details => idempotencyRequestHash({ kind: input.kind, details, ...(input.programId ? { programId: input.programId } : {}),
      documents: files.map(({ checksum, documentType, documentName, isPhotoId }) => ({ checksum, documentType, documentName, isPhotoId })), selfieHash: selfieHash ?? null });
    const legacyFingerprint = registration && fingerprintFor(submissionDetails);
    if (registration) {
      delete submissionDetails.contactNumber;
      delete submissionDetails.email;
    }
    const fingerprint = fingerprintFor(submissionDetails);
    async function saveIntake(tx) {
      const account = await lockMobileSession(tx, session);
      const details = registration ? registrationIntakeDetails(submissionDetails, account) : { ...submissionDetails };
      assertMobileBeneficiaryAccess(account);
      if (account.link.accountId !== accountId || (!registration && intakeId === accountId)) throw conflict();
      const existing = await tx.mobileIntake.findUnique({ where: { intakeId }, select: { ...intakeDetailsSelect, accountId: true, fingerprint: true } });
      if (existing && (existing.accountId !== accountId || existing.kind !== input.kind)) throw conflict();
      if (existing && existing.status !== "CORRECTION" && [fingerprint, legacyFingerprint].includes(existing.fingerprint)) {
        return { intake: registration ? { ...existing, details: registrationIntakeDetails(existing.details, account) } : existing, notifications: [] };
      }
      if (profileChange && existing?.status === "SUBMITTED") {
        throw new AppError(409, "PROFILE_CHANGE_PENDING", "You already have a profile change request in progress.", { intakeId });
      }
      if (existing ? existing.status !== "CORRECTION" || input.revision !== existing.revision : input.revision !== undefined) throw conflict();
      if (profileChange) details.current = await checkProfileChangeSubmission(tx, account, intakeId, details, files);
      if (registration) {
        if (account.link.status === "LINKED") throw conflict();
        if (input.details.barangayId && input.details.barangayId !== account.link.barangayId) {
          throw new AppError(400, "MOBILE_BARANGAY_MISMATCH", "Use the barangay on the current link request.");
        }
        const { firstName, middleName, lastName, birthDate } = input.details;
        const changed = await tx.mobileBeneficiaryAccount.updateMany({ where: { accountId, revision: account.link.revision, status: { not: "LINKED" } },
          data: { firstName, middleName: middleName ?? null, lastName, birthDate, status: "PENDING", reviewNote: null, revision: { increment: 1 } } });
        if (changed.count !== 1) throw conflict();
        if (input.programId) {
          const { programId, programCode, programName } = await getMobileApplicationProgram(tx, input.programId);
          details.program = { programId, programCode, programName };
        }
      }
      const values = { details, files, fingerprint, faceCheck, selfie, selfieExpiresAt, status: "SUBMITTED", correction: {}, submittedAt: new Date() };
      let intake;
      if (existing) {
        const changed = await tx.mobileIntake.updateMany({ where: { intakeId, status: "CORRECTION", revision: existing.revision }, data: { ...values, revision: { increment: 1 } } });
        if (changed.count !== 1) throw conflict();
        intake = await tx.mobileIntake.findUniqueOrThrow({ where: { intakeId }, select: intakeDetailsSelect });
      } else {
        intake = await tx.mobileIntake.create({ data: { intakeId, accountId, kind: input.kind, ...values }, select: intakeDetailsSelect });
      }
      const recipients = await tx.user.findMany({ where: { isActive: true, archivedAt: null, OR: [
        { role: "SYSTEM_ADMIN" }, { role: "BARANGAY_FACILITATOR", barangayId: account.link.beneficiary?.barangayId ?? account.link.barangayId },
      ] }, select: { userId: true } });
      const notifications = [];
      for (const { userId } of recipients) notifications.push(await createStaffNotification({ userId,
        notificationType: "MOBILE_INTAKE_SUBMITTED",
        title: profileChange ? "Profile change requested" : registration ? "Mobile registration submitted" : "Mobile burial request submitted",
        message: "A mobile submission needs review.", targetPath: profileChange
          ? `/beneficiaries?view=profile-changes&profileRequest=${intakeId}`
          : `/beneficiaries?mobileRequest=${intakeId}&requestType=${input.kind}`,
        deduplicationKey: `mobile-intake:${intakeId}:${intake.revision}`,
      }, tx));
      await tx.auditLog.create({ data: { actorType: "BENEFICIARY", action: "MOBILE_INTAKE_SUBMITTED", entityAffected: "MOBILE_ACCOUNT", recordId: accountId,
        details: { intakeId, kind: input.kind, revision: intake.revision, ...(registration ? { consentVersion: input.consentVersion } : {}),
          ...(input.pickupFace && { pickupFace: input.pickupFace }) } } });
      return { intake, notifications, saved: true, previousFiles: existing?.files ?? [] };
    }
    const save = () => prisma.$transaction(saveIntake, { isolationLevel: "Serializable" });
    const outcome = await save().catch(error => {
      if (profileChange && ["P2002", "P2034"].includes(error.code)) return save();
      throw error;
    });
    retained = Boolean(outcome.saved);
    previousFiles = outcome.previousFiles ?? [];
    await Promise.allSettled(outcome.notifications.map(notification => publishStaffNotificationCreated(notification)));
    return intakeToResponse(outcome.intake);
  } catch (error) {
    if (["P2002", "P2034"].includes(error.code)) throw conflict();
    throw error;
  } finally {
    await Promise.all([removeUploadedFile(selfieFile), ...(!retained ? documentsUploaded.map(removeUploadedFile) : previousFiles.map(file => removeUploadedFile({ path: file.filePath })))]);
  }
}

export const intakeStaffScope = staff => {
  const scope = beneficiaryAccessScope(staff);
  return { account: {
    issuer: { not: DELETED_MOBILE_LOGIN_ISSUER },
    ...(staff.role === "BARANGAY_FACILITATOR" && {
      OR: [{ status: { not: "LINKED" }, ...scope }, { status: "LINKED", beneficiary: { is: scope } }],
    }),
  } };
};

export async function getStaffIntake(intakeId, staff, select = intakeDetailsSelect, database = prisma) {
  const intake = await database.mobileIntake.findFirst({ where: { intakeId, OR: [
    profileChangeScope(staff), { kind: { not: profileChangeKind }, ...intakeStaffScope(staff) },
  ] }, select });
  if (!intake) throw new AppError(404, "MOBILE_INTAKE_NOT_FOUND", "Submission was not found.");
  return intake;
}

export function readIntakeSelfie(intake) {
  if (!intake.selfie || !intake.selfieExpiresAt || intake.selfieExpiresAt <= new Date()) {
    throw new AppError(410, "SELFIE_EXPIRED", "The selfie has expired. Request a new capture from the beneficiary.");
  }
  const { mimeType, data } = decryptImportHandoff(intake.selfie, context(intake.intakeId));
  return { mimeType, buffer: Buffer.from(data, "base64") };
}

async function trustedProfile(database, beneficiaryId) {
  if (!beneficiaryId) return null;
  const profile = await database.biometricData.findUnique({ where: { beneficiaryId }, select: biometricProfileInternalSelect });
  return profile?.insightfaceModel === "ArcFace" && profile.livenessPassed && biometricProfileStatus(profile) === "ENROLLED" ? profile : null;
}

const referenceHash = profile => profile ? createHash("sha256").update(`${profile.biometricId}:${profile.consentId}:`).update(profile.faceEmbedding).digest("hex") : null;

export async function compareIntakeFace(intakeId, staff, input) {
  const { beneficiaryId, revision: expected } = input;
  const intake = await getStaffIntake(intakeId, staff, { ...intakeDetailsSelect, selfie: true, account: { select: { barangayId: true } } });
  if (intake.kind !== "REGISTRATION" || intake.status !== "SUBMITTED" || intake.revision !== expected) throw conflict();
  if (beneficiaryId) {
    const found = await prisma.beneficiary.findFirst({ where: { beneficiaryId, barangayId: intake.account.barangayId, status: "ACTIVE" }, select: { beneficiaryId: true } });
    if (!found) throw new AppError(404, "BENEFICIARY_NOT_FOUND", "Choose an active beneficiary in this barangay.");
  }
  const profile = await trustedProfile(prisma, beneficiaryId);
  const selfie = readIntakeSelfie(intake);
  let result, failureReason, portrait, embedding, stagedSelfie;
  try {
    let comparison;
    if (profile) {
      embedding = decryptBiometricTemplate(profile.faceEmbedding, beneficiaryId, profile.consentId);
      comparison = await processBiometricVerification(selfie, embedding);
    } else {
      const identity = intake.files.find(file => file.isPhotoId);
      if (!identity) throw new AppError(422, "ID_PORTRAIT_UNREADABLE", "A photo ID is required for the face check.");
      portrait = await readFile(resolveBeneficiaryDocumentPath(identity.filePath));
      const preparePickupFace = intake.details.pickupFace?.consentGiven ? processing => {
        // The prepared template expires and is deleted with this encrypted selfie.
        stagedSelfie = encryptImportHandoff({
          mimeType: selfie.mimeType, data: selfie.buffer.toString("base64"),
          pickupEnrollment: { revision: expected + 1, processing },
        }, context(intakeId));
      } : undefined;
      comparison = await compareIdentityPortrait({ buffer: portrait }, selfie, preparePickupFace);
    }
    if (comparison.simulated) throw new AppError(503, "REAL_FACE_SERVICE_REQUIRED", "Live identity matching is unavailable.");
    result = comparison.livenessPassed && comparison.matchPassed ? "MATCHED" : "MISMATCH";
    if (!comparison.livenessPassed) failureReason = "LIVENESS_NOT_CONFIRMED";
    else if (!comparison.matchPassed) failureReason = "FACE_MISMATCH";
  } catch (error) {
    if (!(error instanceof AppError) && error.code !== "ENOENT") throw error;
    result = "UNAVAILABLE";
    if (error.code === "ID_PORTRAIT_UNREADABLE" || error.code === "ENOENT") failureReason = "PHOTO_ID_UNREADABLE";
    else if (error.details?.reason === "PROCESSOR_TIMEOUT") failureReason = "PROCESSOR_TIMEOUT";
    else failureReason = error.statusCode < 500 ? "SELFIE_UNREADABLE" : "PROCESSOR_UNAVAILABLE";
  } finally { selfie.buffer.fill(0); portrait?.fill(0); embedding?.fill(0); }
  const faceCheck = { result, source: profile ? "EXISTING_FACE" : "PHOTO_ID", beneficiaryId: beneficiaryId ?? null, reference: referenceHash(profile),
    ...(failureReason ? { failureReason } : {}) };
  const updated = await prisma.mobileIntake.updateMany({ where: { intakeId, ...intakeStaffScope(staff), status: "SUBMITTED", revision: expected },
    data: { faceCheck, revision: { increment: 1 }, ...(stagedSelfie && { selfie: stagedSelfie }) } });
  if (updated.count !== 1) throw conflict();
  return { result, source: faceCheck.source, beneficiaryId: faceCheck.beneficiaryId, failureReason, revision: expected + 1 };
}

export async function assertIntakeMatch(database, intake, beneficiaryId) {
  const target = beneficiaryId ?? null;
  const profile = await trustedProfile(database, target);
  if (intake.status !== "SUBMITTED" || intake.faceCheck?.result !== "MATCHED" || intake.faceCheck.beneficiaryId !== target || intake.faceCheck.reference !== referenceHash(profile)) {
    throw new AppError(409, "INTAKE_FACE_REVIEW_REQUIRED", "A successful face check for this record is required. Run the face check or request a correction.");
  }
}

async function attachIntakeFiles(tx, intake, beneficiaryId) {
  const attachments = [];
  let photoIdDocumentId = null;
  for (const { fileId: _fileId, isPhotoId, ...metadata } of intake.files) {
    const existing = await tx.beneficiaryDocument.findFirst({ where: { beneficiaryId, checksum: metadata.checksum,
      documentType: metadata.documentType, documentName: metadata.documentName, reviewStatus: { in: ["SUBMITTED", "ACCEPTED"] } }, select: { documentId: true } });
    const { documentId } = existing ?? await tx.beneficiaryDocument.create({ data: { ...metadata, beneficiaryId, uploadedByBeneficiaryId: beneficiaryId }, select: { documentId: true } });
    if (isPhotoId) photoIdDocumentId = documentId;
    if (!attachments.some(item => item.documentId === documentId)) attachments.push({ documentId, label: (metadata.documentName || metadata.documentType.replaceAll("_", " ")).slice(0, 100) });
  }
  return { attachments, photoIdDocumentId };
}

const profilePersonSelect = Object.fromEntries(["beneficiaryId", "firstName", "middleName", "lastName", "birthDate", "address",
  "sitioPurok", "barangayId"].map(field => [field, true]));

export async function getProfileChangeReview(intakeId, staff, database = prisma) {
  const result = await database.mobileIntake.findFirst({ where: { intakeId, ...profileChangeScope(staff) }, select: {
    ...intakeDetailsSelect, account: { select: { beneficiary: { select: profilePersonSelect } } },
  } });
  if (!result) throw new AppError(404, "MOBILE_INTAKE_NOT_FOUND", "Submission was not found.");
  const { account: { beneficiary }, ...intake } = result;
  const { changes, current } = intake.details;
  const fields = Object.keys(changes);
  const official = profileValues(beneficiary, fields);
  const barangays = changes.barangayId ? await database.barangay.findMany({
    where: { barangayId: { in: [...new Set([changes.barangayId, current.barangayId, official.barangayId])] } },
    select: { barangayId: true, barangayName: true, city: true },
  }) : [];
  return { ...intakeToResponse(intake, true), beneficiary: { ...profileValues(beneficiary, ["firstName", "middleName", "lastName"]),
    beneficiaryId: beneficiary.beneficiaryId, barangayId: beneficiary.barangayId }, official, barangays,
    review: { canApprove: canApproveProfileChange(staff, changes), staleFields: fields.filter(field => official[field] !== current[field]),
      openPickups: await countOpenPickups(database, beneficiary, changes) } };
}

export async function reviewProfileChange(intakeId, staff, input, ipAddress) {
  try {
    return await prisma.$transaction(async tx => {
      const request = await getProfileChangeReview(intakeId, staff, tx);
      if (request.status !== "SUBMITTED" || request.revision !== input.revision) throw conflict();
      const { beneficiaryId } = request.beneficiary;
      const { changes } = request.details;
      if (input.decision === "APPROVE") {
        if (!request.review.canApprove) throw new AppError(403, "PROFILE_CHANGE_ADMIN_REQUIRED", "A System Administrator must approve name, birth date and barangay changes.");
        if (request.review.staleFields.length) {
          throw new AppError(409, "PROFILE_CHANGE_RECORD_UPDATED", "The official record changed. Return this request so the beneficiary can confirm the changes again.");
        }
        if (request.review.openPickups && !input.acknowledgeOpenPickups) {
          throw new AppError(409, "PROFILE_CHANGE_OPEN_PICKUPS", "Review the beneficiary’s open pickups in the previous barangay before approving this move.",
            { openPickups: request.review.openPickups });
        }
        const current = await tx.beneficiary.findUniqueOrThrow({ where: { beneficiaryId }, select: profilePersonSelect });
        const updates = { ...changes, ...(changes.birthDate && { birthDate: new Date(`${changes.birthDate}T00:00:00.000Z`) }) };
        if (changes.barangayId) await ensureActiveBarangay(changes.barangayId, tx);
        if (changesIdentity(changes) || changes.barangayId) await assertNoPotentialDuplicateBeneficiary({ ...current, ...updates }, tx);
        const evidence = await tx.mobileIntake.findUniqueOrThrow({ where: { intakeId }, select: { files: true } });
        await tx.beneficiary.update({ where: { beneficiaryId }, data: updates });
        await attachIntakeFiles(tx, evidence, beneficiaryId);
      }
      const action = { APPROVE: "APPROVED", RETURN: "RETURNED", REJECT: "REJECTED" }[input.decision];
      const status = { APPROVE: "COMPLETED", RETURN: "CORRECTION", REJECT: "REJECTED" }[input.decision];
      await finishIntake(tx, request, status, input.note ? { note: input.note, targets: input.targets ?? [] } : {});
      await tx.auditLog.create({ data: { userId: staff.userId, ipAddress,
        action: input.decision === "APPROVE" ? profileChangeApproval : `BENEFICIARY_PROFILE_CHANGE_${action}`,
        entityAffected: "BENEFICIARY", recordId: beneficiaryId,
        details: { intakeId, ...(input.decision === "APPROVE" ? { before: request.official, after: changes,
          acknowledgedOpenPickups: request.review.openPickups } : { note: input.note, targets: input.targets ?? [] }) } } });
      return { status, beneficiaryId, notificationType: `PROFILE_CHANGE_${action}` };
    }, { isolationLevel: "Serializable" });
  } catch (error) {
    if (error.code === "P2034") throw conflict();
    throw error;
  }
}

export async function finishIntake(tx, intake, status, correction = {}, referralId, details) {
  if (status === "CORRECTION") {
    const allowedTargets = new Set([...Object.keys(intake.kind === profileChangeKind ? intake.details.changes : intake.details), ...intake.files.map(file => file.fileId)]);
    if (intake.kind === "REGISTRATION") allowedTargets.add("selfie");
    if (correction.targets.some(target => !allowedTargets.has(target))) {
      throw new AppError(400, "INVALID_CORRECTION_TARGET", "Choose the fields or files on this submission.");
    }
  }
  const changed = await tx.mobileIntake.updateMany({ where: { intakeId: intake.intakeId, revision: intake.revision, status: "SUBMITTED" },
    data: { status, correction, referralId, details, selfie: null, selfieExpiresAt: null, revision: { increment: 1 } } });
  if (changed.count !== 1) throw conflict();
}

export async function completeRegistrationIntake(tx, intake, beneficiaryId) {
  const { photoIdDocumentId } = await attachIntakeFiles(tx, intake, beneficiaryId);
  const program = intake.details.program;
  let details;
  let notifications = [];
  if (program) {
    let application;
    try {
      const submitted = await submitBeneficiaryEnrollment(tx, beneficiaryId, program.programId);
      application = submitted.enrollment;
      notifications = submitted.notifications;
    } catch (error) {
      if (!(error instanceof AppError) || (!error.code.startsWith("PROGRAM_") && error.code !== "MISSING_REQUIRED_DOCUMENTS")) throw error;
      application = { status: error.code, message: error.message };
    }
    details = { ...intake.details, program: { ...program, application } };
  }
  return { details, registrationProgram: details?.program ?? null, notifications, photoIdDocumentId };
}

export async function enrollPickupFaceAtLink(tx, intake, beneficiaryId, ipAddress) {
  const choice = intake.details.pickupFace;
  if (!choice?.consentGiven || intake.faceCheck?.source !== "PHOTO_ID" || intake.faceCheck.result !== "MATCHED") return null;
  const policy = mobileBiometricPolicy(intake.submittedAt);
  if (choice.consentVersion !== policy.version) return null;

  const capture = await tx.mobileIntake.findUnique({ where: { intakeId: intake.intakeId },
    select: { selfie: true, selfieExpiresAt: true } });
  if (!capture?.selfie || !capture.selfieExpiresAt || capture.selfieExpiresAt <= new Date()) return null;
  let candidate;
  try {
    candidate = decryptImportHandoff(capture.selfie, context(intake.intakeId)).pickupEnrollment;
  } catch {
    return null;
  }
  const processing = candidate?.processing;
  try {
    if (candidate?.revision !== intake.revision || !processing?.livenessPassed || processing.simulated || !processing.embedding) return null;
    await acquireBiometricEnrollmentLock(tx);
    if (capture.selfieExpiresAt <= new Date()) return null;
    if (await tx.biometricData.findUnique({ where: { beneficiaryId }, select: { biometricId: true } })) return null;
    let consent = await tx.biometricConsent.findFirst({ where: { beneficiaryId },
      orderBy: [{ createdAt: "desc" }, { consentId: "desc" }] });
    if (consent && (consentEffectiveStatus(consent) !== "ACTIVE" || consent.consentVersion !== policy.version)) return null;
    if (!consent) {
      consent = await tx.biometricConsent.create({ data: { beneficiaryId, recordedByBeneficiaryId: beneficiaryId,
        consentVersion: policy.version, consentGiven: true, consentedAt: intake.submittedAt, retentionUntil: new Date(policy.retentionUntil) } });
      await tx.auditLog.create({ data: { actorType: "BENEFICIARY", action: "MOBILE_BIOMETRIC_CONSENT_GIVEN",
        entityAffected: "BIOMETRIC_CONSENT", recordId: consent.consentId, ipAddress,
        details: { beneficiaryId, source: "MOBILE_REGISTRATION", intakeId: intake.intakeId, rawCaptureStored: false } } });
    }
    const enrollment = await recordBiometricEnrollment(tx, { beneficiaryId, consentId: consent.consentId, processing,
      actor: { beneficiaryId }, ipAddress, source: "REGISTRATION" });
    return enrollment.duplicateCase ? "PENDING_DUPLICATE_REVIEW" : "ENROLLED";
  } finally {
    processing?.embedding?.fill(0);
  }
}

const portraitTypes = ["VALID_ID", "PWD_ID", "SENIOR_CITIZEN_ID"];

/**
 * A link already proves who the person is: either the live selfie MATCHED the photo ID (or the saved face profile)
 * and staff confirmed the record, or a System Administrator checked the original photo ID with the person at the
 * office (inPerson). Asking for another ID and selfie after the link repeats that check, so the identity is
 * approved with the registration's photo ID.
 */
export async function approveIdentityAtLink(tx, { accountId, intake, photoIdDocumentId, staffUserId, inPerson = false, now = new Date(), revision = false }) {
  if ((!inPerson && intake?.faceCheck?.result !== "MATCHED") || !photoIdDocumentId) return false;
  const document = await tx.beneficiaryDocument.findUnique({ where: { documentId: photoIdDocumentId }, select: { documentType: true, reviewStatus: true } });
  if (!document || !portraitTypes.includes(document.documentType) || !["SUBMITTED", "ACCEPTED"].includes(document.reviewStatus)) return false;
  if (document.reviewStatus === "SUBMITTED") {
    await tx.beneficiaryDocument.update({ where: { documentId: photoIdDocumentId },
      data: { reviewStatus: "ACCEPTED", reviewedById: staffUserId, reviewedAt: now,
        reviewNotes: inPerson ? "Accepted at mobile account linking (original ID checked in person by a System Administrator)."
          : "Accepted at mobile account linking (face check matched)." } });
  }
  await tx.mobileBeneficiaryAccount.update({ where: { accountId },
    data: { identityStatus: "APPROVED", identityDocumentId: photoIdDocumentId, identityNote: null, ...(revision && { revision: { increment: 1 } }) } });
  return true;
}

/** The photo ID document a completed registration intake attached to the beneficiary record. */
export async function intakePhotoIdDocument(database, intake, beneficiaryId) {
  const file = Array.isArray(intake?.files) ? intake.files.find(item => item.isPhotoId) : null;
  if (!file || !beneficiaryId) return null;
  return database.beneficiaryDocument.findFirst({
    where: { beneficiaryId, checksum: file.checksum, documentType: file.documentType, documentName: file.documentName,
      reviewStatus: { in: ["SUBMITTED", "ACCEPTED"] } },
    orderBy: { createdAt: "asc" }, select: { documentId: true },
  });
}

export async function reviewBurialIntake(intakeId, staff, input) {
  try {
    return await prisma.$transaction(async tx => {
      const intake = await getStaffIntake(intakeId, staff, { ...intakeDetailsSelect, account: { select: { beneficiaryId: true, status: true } } }, tx);
      if (intake.kind !== "BURIAL" || intake.status !== "SUBMITTED" || intake.revision !== input.revision) throw conflict();
      let referralId;
      if (input.decision === "RETURN") {
        await finishIntake(tx, intake, "CORRECTION", { note: input.note, targets: input.targets });
      } else {
        assertBurialActionRole(staff, input.decision === "CREATE" ? "create" : "edit");
        const { beneficiaryId, status } = intake.account;
        const active = status === "LINKED" && await tx.beneficiary.findFirst({ where: { beneficiaryId, status: "ACTIVE", ...beneficiaryAccessScope(staff) }, select: { beneficiaryId: true } });
        if (!active) throw new AppError(409, "LINK_REQUIRED", "Link the applicant to an active beneficiary record before creating or updating a referral.");
        const { attachments } = await attachIntakeFiles(tx, intake, beneficiaryId);
        if (input.decision === "CREATE") {
          const data = createBurialSchema.parse({ ...intake.details, ...input.office, beneficiaryId, attachments });
          ({ referralId } = await tx.burialReferral.create({ data: { ...data, deathDate: new Date(`${data.deathDate}T00:00:00Z`), createdById: staff.userId }, select: { referralId: true } }));
        } else {
          const referral = await getBurial(tx, staff, input.referralId);
          if (referral.beneficiaryId !== beneficiaryId) throw new AppError(409, "BURIAL_APPLICANT_MISMATCH", "Choose a referral belonging to this applicant.");
          assertBurialTransition(referral, staff, "edit", input.referralVersion);
          if (referral.deceasedName.trim().toLowerCase() !== intake.details.deceasedName.trim().toLowerCase()
            || referral.deathDate.toISOString().slice(0, 10) !== intake.details.deathDate) {
            throw new AppError(409, "BURIAL_SUBJECT_MISMATCH", "Choose the referral for the same deceased person and date of death.");
          }
          const combined = [...referral.attachments, ...attachments.filter(file => !referral.attachments.some(item => item.documentId === file.documentId))];
          if (combined.length > 12) throw new AppError(409, "BURIAL_ATTACHMENT_LIMIT", "This referral supports up to 12 attachments.");
          const updated = await tx.burialReferral.updateMany({ where: { referralId: referral.referralId, version: referral.version, status: referral.status }, data: { attachments: combined, version: { increment: 1 } } });
          if (updated.count !== 1) throw conflict();
          referralId = referral.referralId;
        }
        await finishIntake(tx, intake, "COMPLETED", {}, referralId);
      }
      await tx.auditLog.create({ data: { userId: staff.userId, action: "MOBILE_BURIAL_INTAKE_REVIEWED", entityAffected: "MOBILE_ACCOUNT",
        recordId: intakeId, details: { decision: input.decision, referralId: referralId ?? null, revision: input.revision } } });
      return { referralId: referralId ?? null };
    }, { isolationLevel: "Serializable" });
  } catch (error) {
    if (["P2002", "P2034"].includes(error.code)) throw conflict();
    throw error;
  }
}

export function startMobileSelfieCleanup() {
  const clean = () => prisma.mobileIntake.updateMany({ where: { selfieExpiresAt: { lte: new Date() } }, data: { selfie: null, selfieExpiresAt: null } })
    .catch(error => console.error("Mobile selfie cleanup failed", error.code ?? "DATABASE_ERROR"));
  void clean();
  const timer = setInterval(clean, 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
