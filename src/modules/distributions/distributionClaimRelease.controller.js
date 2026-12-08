import prisma from "../../lib/prisma.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { AppError } from "../../utils/AppError.js";
import { clientIpAddress } from "../../utils/clientIp.js";
import { publishPhysicalReleaseResult } from "../../realtime/publishers.js";
import {
  assertIdempotencyRequestMatches,
  findIdempotencyRecord,
  idempotencyRequestHash,
  requireIdempotencyKey,
  saveIdempotencyRecord,
} from "../../utils/idempotency.js";
import { assertPhysicalReleaseAllowed } from "./distribution.policy.js";
import { saveClaimReceipt } from "./distributionClaimAccountability.controller.js";
import { generateTransactionReference } from "../wallets/wallet.service.js";
import { recordPhysicalReleaseSms } from "../notifications/notification.service.js";
import { pickupNotice } from "../notifications/pickupNotices.service.js";
import {
  assertPhysicalClaimReleasable,
  physicalReleasePackage,
  claimPublicSelect,
  claimToResponse,
  getDistributionClaimParentOrThrow,
} from "./distributionClaim.service.js";

function releaseResponse(claim, receipt = claim.receipt) {
  return {
    success: true,
    data: {
      claim: claimToResponse(claim),
      receipt: receipt ? { receiptNo: receipt.receiptNo, issuedAt: receipt.issuedAt } : null,
      release: {
        method: claim.releaseMethod,
        releasedAt: claim.releasedAt,
        releasedBy: claim.releasedBy,
        package: claim.releasedQuantity != null ? { name: claim.releasedPackageName, unit: claim.releasedPackageUnit, quantity: claim.releasedQuantity } : null,
        evidence: {
          type: claim.releaseEvidenceType,
          reference: claim.releaseEvidenceReference,
          notes: claim.releaseNotes,
        },
      },
      lifecycle: {
        claimId: claim.claimId,
        claimStatus: claim.claimStatus,
        allocationId: claim.allocationId,
        allocationStatus: claim.allocation.allocationStatus,
      },
    },
  };
}

async function replayIfRecorded(identity, requestHash) {
  const record = await findIdempotencyRecord(identity);
  if (!record) return null;
  assertIdempotencyRequestMatches(record, requestHash);
  return {
    replayed: true,
    responseStatus: record.responseStatus,
    responseBody: record.responseBody,
  };
}

export const markPhysicalClaimReleased = asyncHandler(async (req, res) => {
  assertPhysicalReleaseAllowed(req.staffUser);
  const { distributionId, claimId } = req.validatedParams;
  const evidence = req.validatedBody;
  const distribution = await getDistributionClaimParentOrThrow(
    distributionId,
    req.staffUser,
  );
  if (!["PHYSICAL_CASH", "PHYSICAL_GOODS"].includes(distribution.deliveryMode)) {
    throw new AppError(
      409,
      "DISTRIBUTION_NOT_PHYSICAL_GOODS",
      "Select a physical cash or goods pickup distribution.",
    );
  }

  const idempotencyKey = requireIdempotencyKey(req, "physical assistance release");
  const identity = {
    userId: req.auth.userId,
    operation: `PHYSICAL_ASSISTANCE_RELEASE:${distributionId}:${claimId}`,
    idempotencyKey,
  };
  const requestHash = idempotencyRequestHash({ distributionId, claimId, ...evidence });
  const replay = await replayIfRecorded(identity, requestHash);
  if (replay) {
    res.set("Idempotency-Replayed", "true");
    return res.status(replay.responseStatus).json(replay.responseBody);
  }

  let result;
  try {
    result = await prisma.$transaction(async (tx) => {
      const concurrentRecord = await tx.idempotencyRecord.findUnique({
        where: { userId_operation_idempotencyKey: identity },
      });
      if (concurrentRecord) {
        assertIdempotencyRequestMatches(concurrentRecord, requestHash);
        return {
          replayed: true,
          responseStatus: concurrentRecord.responseStatus,
          responseBody: concurrentRecord.responseBody,
        };
      }

      const currentDistribution = await getDistributionClaimParentOrThrow(
        distributionId,
        req.staffUser,
        tx,
      );
      const claim = await tx.claim.findFirst({
        where: { claimId, distributionId },
        select: claimPublicSelect,
      });
      if (!claim) {
        throw new AppError(404, "CLAIM_NOT_FOUND", "Claim verification record was not found.");
      }
      if (claim.claimStatus === "CLAIMED" && claim.releasedAt && claim.releaseMethod === currentDistribution.deliveryMode) {
        return { replayed: true, responseStatus: 200, responseBody: releaseResponse(claim) };
      }
      assertPhysicalClaimReleasable(claim, currentDistribution);
      const cash = currentDistribution.deliveryMode === "PHYSICAL_CASH";
      if (cash && evidence.releasedQuantity !== undefined) {
        throw new AppError(422, "CASH_HANDOVER_QUANTITY", "Use the approved cash amount for this handover.");
      }
      const packageRecord = cash ? {} : physicalReleasePackage(currentDistribution, evidence.releasedQuantity);

      const now = new Date();
      const claimUpdate = await tx.claim.updateMany({
        where: {
          claimId,
          distributionId,
          claimStatus: "VERIFIED",
          isDuplicateFlag: false,
          releasedAt: null,
        },
        data: {
          claimStatus: "CLAIMED",
          releaseMethod: currentDistribution.deliveryMode,
          releasedById: req.auth.userId,
          releasedAt: now,
          releaseEvidenceType: evidence.evidenceType ?? null,
          releaseEvidenceReference: evidence.evidenceReference ?? null,
          releaseNotes: evidence.notes ?? null,
          ...packageRecord,
          claimedAt: now,
        },
      });
      const allocationUpdate = await tx.distributionAllocation.updateMany({
        where: {
          allocationId: claim.allocationId,
          distributionId,
          allocationStatus: "ALLOCATED",
        },
        data: { allocationStatus: "CLAIMED" },
      });
      if (claimUpdate.count !== 1 || allocationUpdate.count !== 1) {
        throw new AppError(
          409,
          "PHYSICAL_RELEASE_CONCURRENT_CHANGE",
          "The claim or allocation changed while release was being recorded. Reload the claim before trying again.",
        );
      }
      if (cash) await debitCashHandover(tx, claim, req.auth.userId, now);

      const { receipt } = await saveClaimReceipt(tx, req, distributionId, claimId);

      const releasedClaim = await tx.claim.findUniqueOrThrow({
        where: { claimId },
        select: claimPublicSelect,
      });
      await tx.auditLog.create({
        data: {
          userId: req.auth.userId,
          action: "PHYSICAL_ASSISTANCE_RELEASED",
          entityAffected: "CLAIM",
          recordId: claimId,
          ipAddress: clientIpAddress(req),
          details: {
            distributionId,
            beneficiaryId: releasedClaim.beneficiaryId,
            allocationId: releasedClaim.allocationId,
            releaseMethod: currentDistribution.deliveryMode,
            evidenceType: releasedClaim.releaseEvidenceType,
            evidenceReference: releasedClaim.releaseEvidenceReference,
            beneficiaryAcknowledged: true,
            ...packageRecord,
            releasedAt: now.toISOString(),
            claimStatus: "CLAIMED",
            allocationStatus: "CLAIMED",
          },
        },
      });

      const goods = packageRecord.releasedQuantity == null ? "physical assistance"
        : `${packageRecord.releasedQuantity} ${packageRecord.releasedPackageUnit} of ${packageRecord.releasedPackageName}`;
      const amount = cash ? `₱${claim.allocation.amount.toFixed(2)}` : goods;
      await tx.notification.createMany({ data: [pickupNotice({
        beneficiaryId: claim.beneficiaryId, distributionId, scheduleId: claim.scheduleId,
        initiatedById: req.auth.userId, type: cash ? "CASH_PICKUP_COMPLETED" : "ASSISTANCE_RELEASED",
        key: claimId, now, message: `${amount} handed over for ${claim.distribution.title}. Receipt ${receipt.receiptNo}.`,
        messageBs: `Nadawat ang ${amount} para sa ${claim.distribution.title}. Resibo ${receipt.receiptNo}.`,
      })], skipDuplicates: true });
      await recordPhysicalReleaseSms(tx, {
        scheduleId: claim.scheduleId, initiatedById: req.auth.userId, amount, receiptNo: receipt.receiptNo, now,
      });
      const responseBody = releaseResponse(releasedClaim, receipt);
      await saveIdempotencyRecord({
        identity,
        requestHash,
        responseStatus: 201,
        responseBody,
        now,
      }, tx);
      return { replayed: false, responseStatus: 201, responseBody };
    }, { isolationLevel: "Serializable" });
  } catch (error) {
    if (["P2002", "P2034"].includes(error.code)) {
      const completed = await replayIfRecorded(identity, requestHash);
      if (completed) result = completed;
      else {
        const claimed = await prisma.claim.findFirst({ where: {
          claimId, distributionId, claimStatus: "CLAIMED", releasedAt: { not: null }, releaseMethod: distribution.deliveryMode,
        }, select: claimPublicSelect });
        if (claimed) return res.set("Idempotency-Replayed", "true").status(200).json(releaseResponse(claimed));
        throw new AppError(
          409,
          "PHYSICAL_RELEASE_CONCURRENT_CHANGE",
          "Another release request changed this claim. Reload it before trying again.",
        );
      }
    } else {
      throw error;
    }
  }

  res.set("Idempotency-Replayed", String(result.replayed));
  await publishPhysicalReleaseResult(distributionId, result);
  return res.status(result.responseStatus).json(result.responseBody);
});

async function debitCashHandover(tx, claim, userId, now) {
  const credit = await tx.transaction.findFirst({ where: {
    claimId: claim.claimId, distributionId: claim.distributionId, beneficiaryId: claim.beneficiaryId,
    transactionType: "BENEFIT_CREDIT", status: "COMPLETED",
  }, select: { amount: true, walletId: true } });
  const amount = claim.allocation.amount;
  if (!credit?.amount.equals(amount)) {
    throw new AppError(409, "CASH_CREDIT_REQUIRED", "The responsible office must authorize the approved credit before cash handover.");
  }
  const saved = await tx.walletAccount.updateMany({
    where: { walletId: credit.walletId, beneficiaryId: claim.beneficiaryId, accountStatus: "ACTIVE",
      balance: { gte: amount }, reservedPayoutAmount: { gte: amount } },
    data: { balance: { decrement: amount }, reservedPayoutAmount: { decrement: amount }, lastTransactionAt: now },
  });
  if (saved.count !== 1) throw new AppError(409, "CASH_RESERVATION_REQUIRED", "The cash credit is unavailable. Refer this claim to the System Administrator.");
  const wallet = await tx.walletAccount.findUniqueOrThrow({ where: { walletId: credit.walletId }, select: { balance: true } });
  await tx.transaction.create({ data: {
    claimId: claim.claimId, beneficiaryId: claim.beneficiaryId, distributionId: claim.distributionId, walletId: credit.walletId,
    amount, initiatedById: userId, transactionType: "CASH_HANDOVER", status: "COMPLETED",
    referenceNo: generateTransactionReference("CASH"), balanceBefore: wallet.balance.plus(amount), balanceAfter: wallet.balance,
    description: "Physical cash handover recorded.",
  } });
}
