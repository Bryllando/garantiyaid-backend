import prisma from "../../lib/prisma.js";
import { AppError } from "../../utils/AppError.js";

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

export function cancelLegacyPayout(claimId, userId, ipAddress, reason) {
  return prisma.$transaction(async tx => {
    const payout = await tx.simulatedPayout.findUnique({ where: { claimId }, include: payoutInclude });
    if (!payout) throw new AppError(404, "PAYOUT_NOT_FOUND", "The historic payout request was not found.");
    if (payout.status === "REVERSED") return payoutToResponse(payout);
    if (payout.status === "COMPLETED") throw new AppError(409, "PAYOUT_ALREADY_COMPLETED", "A completed payout cannot be cancelled.");
    const credit = await tx.transaction.findFirst({
      where: { claimId, transactionType: "BENEFIT_CREDIT", status: "COMPLETED", amount: payout.amount },
      select: { walletId: true },
    });
    if (!credit) throw new AppError(409, "PAYOUT_CREDIT_UNAVAILABLE", "Review the original credit before releasing its reservation.");
    const wallet = await tx.walletAccount.updateMany({
      where: { walletId: credit.walletId, reservedPayoutAmount: { gte: payout.amount } },
      data: { reservedPayoutAmount: { decrement: payout.amount } },
    });
    if (wallet.count !== 1) throw new AppError(409, "PAYOUT_RESERVATION_UNAVAILABLE", "The reservation needs reconciliation.");
    await tx.auditLog.create({ data: {
      userId, ipAddress, action: "LEGACY_PAYOUT_CANCELLED", entityAffected: "CLAIM", recordId: claimId,
      details: { referenceNo: payout.referenceNo, amount: payout.amount.toFixed(2), reason },
    } });
    return payoutToResponse(await tx.simulatedPayout.update({ where: { claimId }, data: { status: "REVERSED" }, include: payoutInclude }));
  }, { isolationLevel: "Serializable" }).catch(error => {
    if (error.code === "P2034") throw new AppError(409, "PAYOUT_CONCURRENT_CHANGE", "The reservation changed. Refresh and try again.");
    throw error;
  });
}
