import { createHash } from "node:crypto";
import prisma from "../../lib/prisma.js";
import { AppError } from "../../utils/AppError.js";
import { closeMobileSessionSockets, leaveBeneficiaryRoom } from "../../realtime/socket.js";
import { publishMobileSessionRevocations } from "../../realtime/notification.relay.js";

const entityAffected = "BENEFICIARY";
const deletedAction = "BENEFICIARY_PERMANENTLY_DELETED";

async function getOwnedMobileAccounts(tx, beneficiaryId) {
  const events = await tx.auditLog.findMany({
    where: {
      entityAffected: "MOBILE_ACCOUNT", action: { in: ["MOBILE_ACCOUNT_DELETED", "MOBILE_ACCOUNT_TRANSFERRED"] },
      details: { path: ["beneficiaryId"], equals: beneficiaryId },
    },
    select: { action: true, recordId: true, details: true },
  });
  const deletedIds = events.filter(event => event.action === "MOBILE_ACCOUNT_DELETED").map(event => event.recordId).filter(Boolean);
  const transferRequestIds = events.filter(event => event.action === "MOBILE_ACCOUNT_TRANSFERRED").map(event => event.details?.requestId).filter(Boolean);
  return tx.mobileBeneficiaryAccount.findMany({
    where: { OR: [
      { beneficiaryId },
      { beneficiaryId: null, status: "REJECTED", accountId: { in: deletedIds }, issuer: "garantiyaid:deleted-login" },
      { beneficiaryId: null, status: "REJECTED", accountId: { in: transferRequestIds }, phoneLogin: null },
      { beneficiaryId: null, status: "REJECTED", issuer: "garantiyaid:transferred-login", subject: { in: transferRequestIds } },
    ] },
    select: { accountId: true, revision: true, phoneLogin: { select: { accountId: true } } }, orderBy: { accountId: "asc" },
  });
}

async function deletionPlan(tx, beneficiaryId) {
  const where = { beneficiaryId };
  const record = await tx.beneficiary.findUnique({ where, select: {
    firstName: true, middleName: true, lastName: true, updatedAt: true,
    walletAccount: { select: { balance: true, reservedPayoutAmount: true } },
    biometricData: { select: { biometricId: true } },
    _count: { select: {
      enrollments: true, allocations: true, schedules: true, claims: true, documents: true, burialReferrals: true,
      biometricAttempts: true, biometricConsents: true, notifications: true, qrTokens: true, transactions: true,
    } },
  } });
  if (!record) throw new AppError(404, "BENEFICIARY_NOT_FOUND", "Beneficiary was not found.");

  const [accounts, officialClaim, issuedReferral, sharedHold] = await Promise.all([
    getOwnedMobileAccounts(tx, beneficiaryId),
    tx.claim.findFirst({ where: { beneficiaryId, OR: [
      { claimStatus: "CLAIMED" }, { claimedAt: { not: null } }, { releasedAt: { not: null } }, { releasedQuantity: { not: null } },
      { allocation: { allocationStatus: "CLAIMED" } },
      { receipt: { isNot: null } }, { simulatedPayout: { isNot: null } }, { disputes: { some: {} } }, { transactions: { some: {} } },
    ] }, select: { claimId: true } }),
    tx.burialReferral.findFirst({ where: { beneficiaryId, status: { in: ["ISSUED", "CLOSED"] } }, select: { referralId: true } }),
    tx.biometricDuplicateCase.findFirst({ where: {
      matchedBeneficiaryId: beneficiaryId, candidateBeneficiaryId: { not: beneficiaryId }, status: { in: ["PENDING", "CONFIRMED"] },
      candidateBiometric: { is: { dataStatus: { in: ["PENDING_DUPLICATE_REVIEW", "DUPLICATE_BLOCKED"] } } },
    }, select: { duplicateCaseId: true } }),
  ]);
  const accountIds = accounts.map(account => account.accountId);
  const phoneIds = accounts.flatMap(account => account.phoneLogin ? [account.phoneLogin.accountId] : []);
  const [intakeCount, conversationCount] = await Promise.all([
    tx.mobileIntake.count({ where: { accountId: { in: accountIds } } }),
    tx.chatbotSession.count({ where: { OR: [where, { mobileAccountId: { in: phoneIds } }] } }),
  ]);
  const rowCounts = record._count;
  const counts = {
    enrollments: rowCounts.enrollments,
    allocations: rowCounts.allocations,
    schedules: rowCounts.schedules,
    claims: rowCounts.claims,
    documents: rowCounts.documents,
    burialReferrals: rowCounts.burialReferrals,
    mobileAccounts: accounts.length,
    mobileSubmissions: intakeCount,
    biometricRecords: rowCounts.biometricAttempts + rowCounts.biometricConsents + Number(Boolean(record.biometricData)),
    notifications: rowCounts.notifications,
    conversations: conversationCount,
    qrTokens: rowCounts.qrTokens,
  };
  const blockers = [];
  if (officialClaim) blockers.push("This record has a recorded release, receipt, payout, or claim dispute.");
  if (rowCounts.transactions || (record.walletAccount && (!record.walletAccount.balance.isZero() || !record.walletAccount.reservedPayoutAmount.isZero()))) {
    blockers.push("This record has wallet ledger activity or funds in the wallet.");
  }
  if (issuedReferral) blockers.push("This record has an issued burial referral.");
  if (sharedHold) blockers.push("Another beneficiary’s biometric review depends on this record.");

  const name = [record.firstName, record.middleName, record.lastName].filter(Boolean).join(" ");
  const confirmation = `DELETE ${name}`;
  const snapshot = createHash("sha256").update(JSON.stringify([beneficiaryId, record.updatedAt, counts, blockers, accounts])).digest("hex");
  return { preview: { name, counts, blockers, confirmation, snapshot }, accountIds, phoneIds };
}

export async function previewBeneficiaryDeletion(beneficiaryId) {
  const { preview } = await deletionPlan(prisma, beneficiaryId);
  return preview;
}

export async function permanentlyDeleteBeneficiary(beneficiaryId, { snapshot, confirmation, reason }, { userId, ipAddress }) {
  let sessionIds;
  try {
    sessionIds = await prisma.$transaction(async tx => {
      const locked = await tx.$queryRaw`SELECT beneficiary_id FROM beneficiaries WHERE beneficiary_id = ${beneficiaryId}::uuid FOR UPDATE`;
      if (!locked.length) {
        const previous = await tx.auditLog.findFirst({ where: { entityAffected, action: deletedAction, recordId: beneficiaryId }, select: { auditId: true } });
        if (previous) return [];
        throw new AppError(404, "BENEFICIARY_NOT_FOUND", "Beneficiary was not found.");
      }

      const { preview, accountIds, phoneIds } = await deletionPlan(tx, beneficiaryId);
      if (preview.blockers.length) throw new AppError(409, "BENEFICIARY_HAS_PROTECTED_RECORDS", preview.blockers.join(" "));
      if (snapshot !== preview.snapshot || confirmation !== preview.confirmation) {
        throw new AppError(409, "BENEFICIARY_DELETION_CHANGED", "The record or confirmation changed. Review the current deletion details and try again.");
      }
      const where = { beneficiaryId };
      const [documents, intakes, sessions, enrollments] = await Promise.all([
        tx.beneficiaryDocument.findMany({ where, select: { filePath: true } }),
        tx.mobileIntake.findMany({ where: { accountId: { in: accountIds } }, select: { intakeId: true, kind: true, files: true } }),
        tx.beneficiaryMobileSession.findMany({ where: { accountId: { in: phoneIds } }, select: { sessionId: true } }),
        tx.enrollment.findMany({ where, select: { enrollmentId: true } }),
      ]);
      const uploads = new Set([...documents.map(document => document.filePath), ...intakes.flatMap(intake => intake.files.map(file => file.filePath))]);
      if (uploads.size) await tx.pendingBeneficiaryFileDeletion.createMany({ data: [...uploads].map(filePath => ({ filePath })), skipDuplicates: true });

      await tx.staffNotification.deleteMany({ where: { targetPath: { in: [
        `/beneficiaries?beneficiary=${beneficiaryId}`,
        ...enrollments.map(({ enrollmentId }) => `/enrollments?enrollment=${enrollmentId}`),
        ...intakes.map(({ intakeId, kind }) => `/beneficiaries?mobileRequest=${intakeId}&requestType=${kind}`),
      ] } } });
      await tx.chatbotSession.deleteMany({ where: { OR: [where, { mobileAccountId: { in: phoneIds } }] } });
      await tx.mobileIntake.deleteMany({ where: { accountId: { in: accountIds } } });
      await tx.beneficiaryMobileAccount.deleteMany({ where: { accountId: { in: phoneIds } } });
      await tx.mobileBeneficiaryAccount.deleteMany({ where: { accountId: { in: accountIds } } });

      await tx.qrScanLog.deleteMany({ where: { OR: [{ qrToken: { is: where } }, { claim: { is: where } }] } });
      await tx.biometricVerificationAttempt.deleteMany({ where });
      await tx.biometricDuplicateCase.deleteMany({ where: { OR: [{ candidateBeneficiaryId: beneficiaryId }, { matchedBeneficiaryId: beneficiaryId }] } });
      await tx.biometricData.deleteMany({ where });
      await tx.biometricConsent.deleteMany({ where });
      await tx.notification.deleteMany({ where });
      await tx.claim.deleteMany({ where });
      await tx.schedule.deleteMany({ where });
      await tx.qrToken.deleteMany({ where });
      await tx.distributionAllocation.deleteMany({ where });
      await tx.enrollment.deleteMany({ where });
      await tx.walletAccount.deleteMany({ where });
      await tx.burialReferral.deleteMany({ where });
      await tx.beneficiaryDocument.deleteMany({ where });
      await tx.beneficiary.delete({ where });
      await tx.auditLog.create({ data: { userId, action: deletedAction, entityAffected, recordId: beneficiaryId, ipAddress,
        details: { reason, ...preview.counts, uploadsQueued: uploads.size },
      } });
      return sessions.map(session => session.sessionId);
    }, { isolationLevel: "Serializable", timeout: 15_000 });
  } catch (error) {
    if (error.code === "P2003" || error.code === "P2034") {
      throw new AppError(409, "BENEFICIARY_DELETION_CHANGED", "Linked records changed or cannot be removed. Review the current deletion details. No records were deleted.");
    }
    throw error;
  }
  leaveBeneficiaryRoom(beneficiaryId);
  for (const sessionId of sessionIds) closeMobileSessionSockets(sessionId);
  if (sessionIds.length) void publishMobileSessionRevocations(sessionIds);
}
