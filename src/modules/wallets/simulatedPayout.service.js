import { createHash } from "node:crypto";
import prisma from "../../lib/prisma.js";
import { env } from "../../config/env.js";
import { AppError } from "../../utils/AppError.js";
import { lockMobileSession } from "../mobile/mobile.service.js";
import { generateTransactionReference } from "./wallet.service.js";

export const PAYOUT_EVENT = "SIMULATED_PAYOUT_COMPLETED";

const payoutInclude = {
  claim: { select: {
    beneficiary: { select: { firstName: true, middleName: true, lastName: true } },
    distribution: { select: { distributionId: true, title: true, program: { select: { programName: true } } } },
    transactions: { where: { transactionType: "SIMULATED_GCASH_PAYOUT" }, select: { transactionId: true, walletId: true } },
  } },
};

export function payoutToResponse(payout) {
  const { claim, claimId, referenceNo, status, amount, destinationLastFour, requestedAt, completedAt } = payout;
  return {
    claimId, referenceNo, status, amount: amount.toFixed(2), maskedDestination: `09•• ••• ${destinationLastFour}`,
    requestedAt, completedAt,
    ...(claim && {
      beneficiary: claim.beneficiary, distribution: claim.distribution,
      receipt: claim.transactions[0] ?? null,
    }),
  };
}

async function runPayoutTransaction(operation) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction(operation, { isolationLevel: "Serializable" });
    } catch (error) {
      if (!["P2034", "P2002"].includes(error.code)) throw error;
      if (attempt === 3) throw new AppError(409, "PAYOUT_CONCURRENT_CHANGE", "The payout changed. Refresh and try again.");
    }
  }
}

async function getPayableCredit(tx, claimId, beneficiaryId) {
  const credit = await tx.transaction.findFirst({
    where: {
      claimId, beneficiaryId, transactionType: "BENEFIT_CREDIT", status: "COMPLETED",
      wallet: { beneficiaryId, accountStatus: "ACTIVE" },
      claim: {
        beneficiaryId, claimStatus: "CLAIMED",
        OR: [{ releaseMethod: "SIMULATED_WALLET" }, { releaseMethod: null, distribution: { deliveryMode: "SIMULATED_WALLET" } }],
        beneficiary: { status: "ACTIVE" },
        allocation: { allocationStatus: "CLAIMED" }, isDuplicateFlag: false,
        disputes: { none: { status: { in: ["OPEN", "UNDER_REVIEW", "REFERRED"] } } },
      },
    },
    select: {
      amount: true, distributionId: true, walletId: true,
      wallet: { select: { balance: true, reservedPayoutAmount: true } },
      claim: { select: { scheduleId: true } },
    },
  });
  if (!credit) throw new AppError(409, "PAYOUT_CREDIT_UNAVAILABLE", "An approved, available assistance credit is required.");
  return credit;
}

export function requestSimulatedPayout(session, { claimId, destination }) {
  return runPayoutTransaction(async (tx) => {
    const account = await lockMobileSession(tx, session);
    const beneficiaryId = account.beneficiaryId;
    if (!beneficiaryId) throw new AppError(409, "LINK_REQUIRED", "Link your beneficiary account first.");
    const existing = await tx.simulatedPayout.findFirst({ where: { claimId, claim: { beneficiaryId } } });
    if (existing) return payoutToResponse(existing);

    const credit = await getPayableCredit(tx, claimId, beneficiaryId);
    const reserved = credit.wallet.reservedPayoutAmount.plus(credit.amount);
    if (reserved.gt(credit.wallet.balance)) {
      throw new AppError(409, "PAYOUT_BALANCE_UNAVAILABLE", "There is not enough unreserved assistance for this payout.");
    }
    await tx.walletAccount.update({
      where: { walletId: credit.walletId },
      data: { reservedPayoutAmount: { increment: credit.amount } },
    });
    const payout = await tx.simulatedPayout.create({ data: {
      claimId, amount: credit.amount, referenceNo: generateTransactionReference("PAYOUT"),
      destinationLastFour: destination.slice(-4),
    } });
    await tx.auditLog.create({ data: {
      actorType: "BENEFICIARY", action: "SIMULATED_PAYOUT_REQUESTED", entityAffected: "CLAIM", recordId: claimId,
      details: { referenceNo: payout.referenceNo, amount: payout.amount.toFixed(2) },
    } });
    return payoutToResponse(payout);
  });
}

export async function listSimulatedPayouts({ distributionId, page, status }) {
  const where = { claim: { distributionId }, ...(status && { status }) };
  const pageSize = 20;
  return prisma.$transaction(async (tx) => {
    const rows = await tx.simulatedPayout.findMany({ where, include: payoutInclude, skip: (page - 1) * pageSize, take: pageSize,
      orderBy: [{ requestedAt: "desc" }, { claimId: "desc" }] });
    const total = await tx.simulatedPayout.count({ where });
    return { payouts: rows.map(payoutToResponse), total, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
  }, { isolationLevel: "RepeatableRead" });
}

export function approveSimulatedPayout(claimId, userId, ipAddress) {
  return runPayoutTransaction(async (tx) => {
    const payout = await tx.simulatedPayout.findUnique({
      where: { claimId }, include: { claim: { select: { beneficiaryId: true } } },
    });
    if (!payout) throw new AppError(404, "PAYOUT_NOT_FOUND", "The simulated payout request was not found.");
    if (payout.status === "COMPLETED") {
      return payoutToResponse(await tx.simulatedPayout.findUniqueOrThrow({ where: { claimId }, include: payoutInclude }));
    }
    const beneficiaryId = payout.claim.beneficiaryId;
    const credit = await getPayableCredit(tx, claimId, beneficiaryId);
    if (!credit.amount.equals(payout.amount) || credit.wallet.reservedPayoutAmount.lt(payout.amount)) {
      throw new AppError(409, "PAYOUT_RESERVATION_UNAVAILABLE", "The payout no longer matches the reserved assistance.");
    }
    const failed = env.payoutSimulatedFailureMode === "ALWAYS_FAIL";
    const data = failed ? { status: "FAILED" } : { status: "COMPLETED", completedAt: new Date() };
    const { referenceNo, amount } = payout;
    if (!failed) {
      const wallet = await tx.walletAccount.update({
        where: { walletId: credit.walletId },
        data: { balance: { decrement: amount }, reservedPayoutAmount: { decrement: amount }, lastTransactionAt: data.completedAt },
      });
      await tx.transaction.create({ data: {
        claimId, beneficiaryId, distributionId: credit.distributionId, walletId: wallet.walletId, initiatedById: userId,
        amount, transactionType: "SIMULATED_GCASH_PAYOUT", status: "COMPLETED", referenceNo,
        balanceBefore: credit.wallet.balance, balanceAfter: wallet.balance, createdAt: data.completedAt,
        description: `Simulated GCash payout to number ending in ${payout.destinationLastFour}.`,
      } });
      await tx.notification.create({ data: {
        beneficiaryId, distributionId: credit.distributionId, scheduleId: credit.claim.scheduleId, initiatedById: userId,
        channel: "IN_APP", notificationType: PAYOUT_EVENT, status: "SENT", sentAt: data.completedAt,
        providerReference: referenceNo,
        deduplicationKey: createHash("sha256").update(referenceNo).digest("hex"),
        message: `Your ₱${amount.toFixed(2)} simulated GCash payout to the number ending in ${payout.destinationLastFour} is complete. Reference ${referenceNo}. Simulation · No real funds transferred.`,
        messageBs: `Kompleto na ang imong simulated GCash payout nga ₱${amount.toFixed(2)} sa numero nga nagtapos sa ${payout.destinationLastFour}. Reference ${referenceNo}. Walay tinuod nga kuwarta nga gibalhin.`,
      } });
    }
    await tx.auditLog.create({ data: {
      userId, ipAddress, action: failed ? "SIMULATED_PAYOUT_FAILED" : "SIMULATED_PAYOUT_COMPLETED",
      entityAffected: "CLAIM", recordId: claimId, details: { referenceNo, amount: amount.toFixed(2) },
    } });
    return payoutToResponse(await tx.simulatedPayout.update({ where: { claimId }, data, include: payoutInclude }));
  });
}
