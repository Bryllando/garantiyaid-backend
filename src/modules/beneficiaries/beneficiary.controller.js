import prisma from "../../lib/prisma.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { AppError } from "../../utils/AppError.js";
import { clientIpAddress } from "../../utils/clientIp.js";
import { buildAuditChanges } from "../audit/audit.service.js";
import {
  assertNoPotentialDuplicateBeneficiary,
  beneficiarySelect,
  createBeneficiaryRecord,
  ensureActiveBarangay,
  getBeneficiaryOrThrow,
} from "./beneficiary.service.js";
import {
  assertBeneficiaryUpdateAllowed,
  resolveBeneficiaryListBarangay,
} from "./beneficiary.policy.js";
import { assertBiometricConsentManageAllowed } from "../biometrics/biometric.policy.js";
import { publishBeneficiaryEvent, leaveBeneficiaryRoom } from "../../realtime/socket.js";
import { BENEFICIARY_REMOVED_NOTICE } from "../mobile/mobileNotifications.service.js";
import { queueMobilePushDeliveries } from "../mobile/mobilePush.service.js";
import { latestProfileChange } from "../mobile/profileChange.service.js";
import { permanentlyDeleteBeneficiary, previewBeneficiaryDeletion } from "./beneficiaryDeletion.service.js";

async function writeBeneficiary(operation) {
  try {
    return await prisma.$transaction(operation, { isolationLevel: "Serializable" });
  } catch (error) {
    if (error.code === "P2034") throw new AppError(409, "BENEFICIARY_CONCURRENT_CHANGE", "Beneficiary records changed while saving. Search for the existing record before retrying.");
    throw error;
  }
}

export const createBeneficiary = asyncHandler(async (req, res) => {
  const beneficiary = await writeBeneficiary(async (tx) => {
    const beneficiaryId = await createBeneficiaryRecord(tx, req.validatedBody, req.staffUser, {
      ipAddress: clientIpAddress(req),
    });
    return tx.beneficiary.findUniqueOrThrow({
      where: { beneficiaryId },
      select: beneficiarySelect,
    });
  });

  res.status(201).json({ success: true, data: { beneficiary } });
});

export const listBeneficiaries = asyncHandler(async (req, res) => {
  const { page, pageSize, search, barangayId, status, city, sitioPurok } = req.validatedQuery;
  const scopedBarangayId = resolveBeneficiaryListBarangay(req.staffUser, barangayId);
  const where = {
    ...(scopedBarangayId ? { barangayId: scopedBarangayId } : {}),
    status: status ?? { not: "ARCHIVED" },
    ...(city ? { barangay: { city: { equals: city, mode: "insensitive" } } } : {}),
    ...(sitioPurok ? { sitioPurok: { equals: sitioPurok, mode: "insensitive" } } : {}),
    ...(search ? {
      OR: [
        { AND: search.trim().split(/\s+/).map(term => ({ OR: ["firstName", "middleName", "lastName"].map(field => ({ [field]: { contains: term, mode: "insensitive" } })) })) },
        { sitioPurok: { contains: search, mode: "insensitive" } },
        { email: { contains: search, mode: "insensitive" } },
        { philsysNumber: { contains: search, mode: "insensitive" } },
      ],
    } : {}),
  };

  const [beneficiaries, total] = await Promise.all([
    prisma.beneficiary.findMany({
      where,
      select: beneficiarySelect,
      orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.beneficiary.count({ where }),
  ]);

  res.status(200).json({
    success: true,
    data: {
      beneficiaries,
      pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
    },
  });
});

export const getBeneficiary = asyncHandler(async (req, res) => {
  const beneficiary = await getBeneficiaryOrThrow(
    req.validatedParams.beneficiaryId,
    req.staffUser,
  );

  const linked = beneficiary.mobileAccount?.status === "LINKED";
  const [intake, mobileAccountDeletion, profileChange] = await Promise.all([
    linked ? prisma.mobileIntake.findFirst({
      where: { kind: "REGISTRATION", status: "COMPLETED", account: { beneficiaryId: beneficiary.beneficiaryId } },
      select: { details: true },
    }) : null,
    linked && req.staffUser.role === "SYSTEM_ADMIN" ? prisma.mobileBeneficiaryAccount.findFirst({
      where: { beneficiaryId: beneficiary.beneficiaryId, status: "LINKED", phoneLogin: { is: { deletedAt: null } } },
      select: { accountId: true, revision: true },
    }) : null,
    latestProfileChange(beneficiary.beneficiaryId),
  ]);
  res.status(200).json({ success: true, data: { beneficiary: {
    ...beneficiary, registrationProgram: intake?.details?.program, ...(mobileAccountDeletion && { mobileAccountDeletion }),
    ...(profileChange && { lastProfileChange: { intakeId: profileChange.details.intakeId, approvedAt: profileChange.createdAt,
      fields: Object.keys(profileChange.details.after) } }),
  } } });
});

export const updateBeneficiary = asyncHandler(async (req, res) => {
  const { expectedContactNumber, ...changes } = req.validatedBody;
  assertBeneficiaryUpdateAllowed(req.staffUser, changes);
  const beneficiary = await writeBeneficiary(async (tx) => {
    const existingBeneficiary = await getBeneficiaryOrThrow(req.validatedParams.beneficiaryId, req.staffUser, tx);
    if (existingBeneficiary.status === "ARCHIVED") {
      throw new AppError(409, "BENEFICIARY_ARCHIVED", "This beneficiary record has been removed from active use.");
    }
    if (expectedContactNumber !== undefined) {
      if (existingBeneficiary.contactNumber !== expectedContactNumber) {
        throw new AppError(409, "BENEFICIARY_CONTACT_CHANGED", "The record’s mobile number changed. Open the beneficiary record to review it before updating.");
      }
      const linkedNumber = await tx.mobileBeneficiaryAccount.findFirst({ where: {
        beneficiaryId: existingBeneficiary.beneficiaryId, status: "LINKED",
        phoneLogin: { is: { contactNumber: changes.contactNumber, verifiedAt: { not: null }, deletedAt: null } },
      }, select: { accountId: true } });
      if (!linkedNumber) throw new AppError(409, "BENEFICIARY_CONTACT_CHANGED", "The linked mobile account no longer verifies this number. Review the account before updating.");
    }
    if (changes.barangayId) await ensureActiveBarangay(changes.barangayId, tx);
    await assertNoPotentialDuplicateBeneficiary({ ...existingBeneficiary, ...changes, beneficiaryId: existingBeneficiary.beneficiaryId }, tx);
    const updatedBeneficiary = await tx.beneficiary.update({
      where: { beneficiaryId: existingBeneficiary.beneficiaryId },
      data: changes,
      select: beneficiarySelect,
    });

    const auditChanges = buildAuditChanges(existingBeneficiary, updatedBeneficiary, Object.keys(changes), ["status", "barangayId"]);
    const barangayChange = auditChanges.find(({ field }) => field === "barangayId");
    if (barangayChange) {
      barangayChange.before = existingBeneficiary.barangay?.barangayName ?? barangayChange.before;
      barangayChange.after = updatedBeneficiary.barangay?.barangayName ?? barangayChange.after;
    }
    if (auditChanges.length) await tx.auditLog.create({
      data: {
        userId: req.auth.userId,
        action: "BENEFICIARY_UPDATED",
        entityAffected: "BENEFICIARY",
        recordId: updatedBeneficiary.beneficiaryId,
        ipAddress: clientIpAddress(req),
        details: { changedFields: auditChanges.map(({ field }) => field), changes: auditChanges },
      },
    });

    return updatedBeneficiary;
  });

  res.status(200).json({ success: true, data: { beneficiary } });
});

export const archiveBeneficiary = asyncHandler(async (req, res) => {
  const { beneficiaryId } = req.validatedParams;
  const { reason } = req.validatedBody;
  const { beneficiary, notification } = await writeBeneficiary(async (tx) => {
    const existing = await getBeneficiaryOrThrow(beneficiaryId, req.staffUser, tx);
    if (existing.status === "ARCHIVED") return { beneficiary: existing };

    const beneficiary = await tx.beneficiary.update({ where: { beneficiaryId },
      data: { status: "ARCHIVED", archiveReason: reason }, select: beneficiarySelect });
    await tx.qrToken.updateMany({ where: { beneficiaryId, qrStatus: "ACTIVE" }, data: { qrStatus: "REVOKED" } });
    await tx.auditLog.create({ data: { userId: req.auth.userId, action: "BENEFICIARY_ARCHIVED", entityAffected: "BENEFICIARY",
      recordId: beneficiaryId, ipAddress: clientIpAddress(req), details: { reason, previousStatus: existing.status } } });
    if (beneficiary.mobileAccount?.status !== "LINKED") return { beneficiary };

    const notification = await tx.notification.create({ data: {
      beneficiaryId, initiatedById: req.auth.userId, channel: "IN_APP", notificationType: BENEFICIARY_REMOVED_NOTICE,
      status: "SENT", providerMode: "IN_APP", simulated: false, sentAt: new Date(),
      message: `Staff removed your mobile access to this beneficiary record. Reason: ${reason} Contact your barangay office about your program or pickup.`,
      messageBs: `Gitangtang sa staff ang mobile access sa imong rekord. Rason: ${reason} Kontaka ang opisina sa barangay bahin sa imong programa o pickup.`,
    }, select: { notificationId: true, beneficiaryId: true } });
    await queueMobilePushDeliveries(tx, [notification]);
    return { beneficiary, notification };
  });
  if (notification) {
    publishBeneficiaryEvent(beneficiaryId, { type: BENEFICIARY_REMOVED_NOTICE, notificationId: notification.notificationId });
    leaveBeneficiaryRoom(beneficiaryId);
  }
  res.json({ success: true, data: { beneficiary } });
});

export const restoreBeneficiary = asyncHandler(async (req, res) => {
  const { beneficiaryId } = req.validatedParams;
  const { reason } = req.validatedBody;
  const beneficiary = await writeBeneficiary(async (tx) => {
    const existing = await getBeneficiaryOrThrow(beneficiaryId, req.staffUser, tx);
    if (existing.status !== "ARCHIVED") {
      throw new AppError(409, "BENEFICIARY_NOT_ARCHIVED", "Only archived beneficiary records can be restored.");
    }
    const archive = await tx.auditLog.findFirst({
      where: { entityAffected: "BENEFICIARY", recordId: beneficiaryId, action: "BENEFICIARY_ARCHIVED" },
      orderBy: [{ createdAt: "desc" }, { auditId: "desc" }],
      select: { auditId: true, details: true },
    });
    const previousStatus = archive?.details?.previousStatus;
    // A record without a prior status needs an explicit activation decision.
    const status = ["ACTIVE", "INACTIVE", "SUSPENDED"].includes(previousStatus) ? previousStatus : "INACTIVE";
    const restored = await tx.beneficiary.update({ where: { beneficiaryId },
      data: { status, archiveReason: null }, select: beneficiarySelect });
    await tx.auditLog.create({ data: {
      userId: req.auth.userId, action: "BENEFICIARY_RESTORED", entityAffected: "BENEFICIARY", recordId: beneficiaryId,
      ipAddress: clientIpAddress(req), details: { reason, previousStatus: "ARCHIVED", restoredStatus: status, archiveAuditId: archive?.auditId ?? null },
    } });
    return restored;
  });
  res.json({ success: true, data: { beneficiary } });
});

export const getBeneficiaryDeletionPreview = asyncHandler(async (req, res) => {
  res.set("Cache-Control", "no-store");
  const preview = await previewBeneficiaryDeletion(req.validatedParams.beneficiaryId);
  res.status(200).json({ success: true, data: { preview } });
});

export const deleteBeneficiary = asyncHandler(async (req, res) => {
  await permanentlyDeleteBeneficiary(req.validatedParams.beneficiaryId, req.validatedBody, {
    userId: req.auth.userId, ipAddress: clientIpAddress(req),
  });
  res.status(200).json({ success: true, data: { deleted: true } });
});

export const recordBiometricConsent = asyncHandler(async (req, res) => {
  assertBiometricConsentManageAllowed(req.staffUser);
  const beneficiary = await getBeneficiaryOrThrow(
    req.validatedParams.beneficiaryId,
    req.staffUser,
  );

  const consent = await prisma.$transaction(async (tx) => {
    const revokedConsents = await tx.biometricConsent.updateMany({
      where: {
        beneficiaryId: beneficiary.beneficiaryId,
        consentGiven: true,
        revokedAt: null,
      },
      data: { revokedAt: new Date() },
    });

    const revokedProfiles = await tx.biometricData.updateMany({
      where: {
        beneficiaryId: beneficiary.beneficiaryId,
        dataStatus: { in: ["ACTIVE", "PENDING_DUPLICATE_REVIEW", "DUPLICATE_BLOCKED"] },
      },
      data: { dataStatus: "REVOKED" },
    });

    const recordedConsent = await tx.biometricConsent.create({
      data: {
        beneficiaryId: beneficiary.beneficiaryId,
        recordedById: req.auth.userId,
        consentedAt: new Date(),
        ...req.validatedBody,
      },
    });

    await tx.auditLog.create({
      data: {
        userId: req.auth.userId,
        action: "BIOMETRIC_CONSENT_RECORDED",
        entityAffected: "BIOMETRIC_CONSENT",
        recordId: recordedConsent.consentId,
        ipAddress: clientIpAddress(req),
        details: {
          consentGiven: req.validatedBody.consentGiven,
          consentVersion: req.validatedBody.consentVersion,
          priorConsentCountRevoked: revokedConsents.count,
          priorBiometricProfileRevoked: revokedProfiles.count === 1,
          rawCaptureStored: false,
        },
      },
    });

    return recordedConsent;
  });

  res.status(201).json({
    success: true,
    data: {
      consent: { ...consent, consentStatus: consent.consentGiven ? "ACTIVE" : "DECLINED" },
      biometricEnrollmentRequired: consent.consentGiven,
    },
  });
});
