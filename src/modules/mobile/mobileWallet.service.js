import prisma from "../../lib/prisma.js";
import { distributionSlotToResponse } from "../distributions/distributionSlot.service.js";
import { transactionSignedAmount } from "../wallets/wallet.service.js";
import { QR_VERIFICATION_REQUIREMENTS } from "../distributions/distributionClaim.service.js";
import { payoutToResponse } from "../wallets/simulatedPayout.service.js";
import { getMobileOverview } from "./mobileOverview.service.js";

import { mobileTransferEntry, mobileWalletSummary, walletNumberFor } from "./mobileWalletActions.service.js";

// What this API lets the app do besides reading: open a wallet and send simulated transfers.
export const MOBILE_WALLET_CAPABILITIES = Object.freeze(["create_wallet", "transfer"]);

const programSelect = { programId: true, programCode: true, programName: true };
const program = value => ({ id: value.programId, code: value.programCode, name: value.programName });
const iso = value => value?.toISOString() ?? null;
const claimSelect = {
  claimId: true, distributionId: true, scheduleId: true, claimStatus: true,
  verificationMethod: true, verifiedAt: true, claimedAt: true, createdAt: true,
  releaseMethod: true, releasedAt: true, releasedPackageName: true, releasedPackageUnit: true,
  releasedQuantity: true, isDuplicateFlag: true,
  allocation: { select: { amount: true } },
  distribution: { select: { distributionDate: true, deliveryMode: true, program: { select: programSelect } } },
  schedule: { select: { slot: { select: { slotStart: true, slotEnd: true } } } },
  receipt: { select: { receiptNo: true, issuedAt: true } },
  simulatedPayout: true,
  disputes: { where: { status: { in: ["OPEN", "UNDER_REVIEW", "REFERRED"] } }, select: { disputeId: true }, take: 1 },
};

function mobileClaim(claim) {
  return {
    id: claim.claimId, distributionId: claim.distributionId, scheduleId: claim.scheduleId,
    status: claim.claimStatus.toLowerCase(), verificationMethod: claim.verificationMethod.toLowerCase(),
    claimedAt: iso(claim.claimedAt), createdAt: iso(claim.createdAt), verifiedAt: iso(claim.verifiedAt),
    date: distributionSlotToResponse(claim.schedule.slot).slotStart.slice(0, 10),
    amount: Number(claim.allocation.amount), program: program(claim.distribution.program),
    deliveryMode: (claim.releaseMethod ?? claim.distribution.deliveryMode).toLowerCase(),
    releasedAt: iso(claim.releasedAt),
    package: claim.releasedQuantity === null ? null : {
      name: claim.releasedPackageName, unit: claim.releasedPackageUnit, quantity: claim.releasedQuantity,
    },
    receipt: claim.receipt ? { number: claim.receipt.receiptNo, issuedAt: iso(claim.receipt.issuedAt) } : null,
    payout: claim.simulatedPayout ? payoutToResponse(claim.simulatedPayout) : null,
    needsReview: claim.isDuplicateFlag || claim.disputes.length > 0,
  };
}

export async function getMobileWallet(session) {
  const beneficiaryId = session.account.beneficiaryId;
  return prisma.$transaction(async tx => {
    const ownClaim = { beneficiaryId, allocation: { beneficiaryId }, schedule: { beneficiaryId } };
    const [wallet, claims, transactions, overview, allocations] = await Promise.all([
      tx.walletAccount.findUnique({ where: { beneficiaryId }, select: {
        walletId: true, balance: true, reservedPayoutAmount: true, currency: true, accountStatus: true, lastTransactionAt: true,
      } }),
      // ponytail: own-account prototype history is unpaginated; add cursor pagination before a large pilot.
      tx.claim.findMany({ where: ownClaim, select: claimSelect, orderBy: [{ updatedAt: "desc" }, { claimId: "desc" }] }),
      tx.transaction.findMany({ where: {
        beneficiaryId, wallet: { beneficiaryId }, claim: ownClaim,
        transactionType: { in: ["BENEFIT_CREDIT", "BENEFIT_REVERSAL", "SIMULATED_GCASH_PAYOUT", "CASH_HANDOVER"] },
      }, select: {
        transactionId: true, claimId: true, amount: true, transactionType: true, referenceNo: true,
        status: true, createdAt: true, claim: { select: {
          claimStatus: true, claimedAt: true,
          distribution: { select: { distributionDate: true, program: { select: programSelect } } },
        } },
      }, orderBy: [{ createdAt: "desc" }, { transactionId: "desc" }] }),
      getMobileOverview(session, tx),
      tx.distributionAllocation.findMany({
        where: { beneficiaryId, allocationStatus: "ALLOCATED", enrollment: { status: "APPROVED" },
          distribution: { status: "OPEN", program: { status: "ACTIVE" }, deliveryMode: { in: ["PHYSICAL_CASH", "PHYSICAL_GOODS"] } } },
        select: { amount: true, distribution: { select: { distributionId: true, title: true, deliveryMode: true, verificationRequirement: true,
          packageName: true, packageUnit: true, packageQuantity: true, program: { select: programSelect },
          schedules: { where: { beneficiaryId, status: { in: ["SCHEDULED", "CHECKED_IN"] }, slot: { slotStatus: { not: "CLOSED" } } },
            select: { scheduleId: true, status: true, queueNumber: true, slot: { select: { slotStart: true, slotEnd: true, location: true } },
              claim: { select: { claimStatus: true, isDuplicateFlag: true,
                disputes: { where: { status: { in: ["OPEN", "UNDER_REVIEW", "REFERRED"] } }, select: { disputeId: true }, take: 1 },
                transactions: { where: { transactionType: "BENEFIT_CREDIT", status: "COMPLETED" }, select: { transactionId: true }, take: 1 },
              } },
            },
          },
        } } },
      }),
    ]);
    // Simulated transfers are not tied to a claim; the other side of each is named by its wallet number.
    const transfers = wallet ? await tx.transaction.findMany({
      where: { walletId: wallet.walletId, beneficiaryId, claimId: null, transactionType: { in: ["SIMULATED_TRANSFER_OUT", "SIMULATED_TRANSFER_IN"] } },
      orderBy: [{ createdAt: "desc" }, { transactionId: "desc" }],
    }) : [];
    const pairs = transfers.length ? await tx.transaction.findMany({
      where: { transferGroupId: { in: transfers.map((entry) => entry.transferGroupId).filter(Boolean) }, walletId: { not: wallet.walletId } },
      select: { transferGroupId: true, walletId: true },
    }) : [];
    const counterpart = new Map(pairs.map((pair) => [pair.transferGroupId, walletNumberFor(pair.walletId)]));
    const now = new Date();
    const pickups = allocations.flatMap(({ amount, distribution }) => distribution.schedules.flatMap(schedule => {
      const claim = schedule.claim;
      if (claim && ["CLAIMED", "VOIDED", "REJECTED"].includes(claim.claimStatus)) return [];
      if (schedule.status === "SCHEDULED" && schedule.slot.slotEnd <= now) return [];
      const cash = distribution.deliveryMode === "PHYSICAL_CASH";
      const ready = claim?.claimStatus === "VERIFIED" && (!cash || claim.transactions.length > 0);
      const status = claim?.isDuplicateFlag || claim?.disputes.length ? "under_review"
        : ready ? "ready_for_handover" : claim?.claimStatus === "VERIFIED" ? "awaiting_credit" : "scheduled";
      return [{
        scheduleId: schedule.scheduleId, distributionId: distribution.distributionId, title: distribution.title,
        program: program(distribution.program), status, mode: cash ? "cash" : "goods",
        amount: cash ? Number(amount) : null,
        package: cash ? null : { name: distribution.packageName, unit: distribution.packageUnit, quantity: distribution.packageQuantity },
        ...distributionSlotToResponse(schedule.slot), queueNumber: schedule.queueNumber,
        verificationRequirement: distribution.verificationRequirement,
        canShowQr: status === "scheduled" && QR_VERIFICATION_REQUIREMENTS.includes(distribution.verificationRequirement),
      }];
    })).sort((a, b) => a.slotStart.localeCompare(b.slotStart) || a.scheduleId.localeCompare(b.scheduleId));
    const history = claims.map(mobileClaim);
    const schedule = overview.nextSchedule;
    let currentClaim = null;
    if (schedule) {
      const record = history.find(claim => claim.scheduleId === schedule.id);
      if (record) {
        const { createdAt, ...current } = record;
        currentClaim = { ...current, queueNumber: schedule.queueNumber, location: schedule.location };
      } else {
        const allocation = await tx.distributionAllocation.findFirstOrThrow({ where: {
          beneficiaryId, distributionId: schedule.distributionId, allocationStatus: "ALLOCATED",
          enrollment: { status: "APPROVED" },
        }, select: { amount: true, distribution: { select: { deliveryMode: true } } } });
        currentClaim = {
          id: null, distributionId: schedule.distributionId, scheduleId: schedule.id,
          status: "not_claimed", verificationMethod: null, claimedAt: null,
          date: schedule.date, queueNumber: schedule.queueNumber, location: schedule.location,
          amount: Number(allocation.amount), program: {
            id: schedule.program.id, code: schedule.program.code, name: schedule.program.name,
          },
          deliveryMode: allocation.distribution.deliveryMode.toLowerCase(),
          verifiedAt: null, releasedAt: null, package: null, receipt: null, needsReview: false,
        };
      }
    }
    return {
      capabilities: MOBILE_WALLET_CAPABILITIES,
      wallet: wallet ? mobileWalletSummary(wallet) : null,
      currentClaim, claims: history,
      pickups,
      cashRemaining: pickups.reduce((sum, pickup) => sum + Math.round((pickup.amount ?? 0) * 100), 0) / 100,
      transactions: [...transfers.map(entry => mobileTransferEntry(entry, counterpart.get(entry.transferGroupId))), ...transactions.map(entry => ({
        id: entry.transactionId, claimId: entry.claimId, amount: transactionSignedAmount(entry),
        type: entry.transactionType.toLowerCase(), reference: entry.referenceNo,
        status: entry.status.toLowerCase(), createdAt: iso(entry.createdAt),
        claimStatus: entry.claim.claimStatus.toLowerCase(), claimedAt: iso(entry.claim.claimedAt),
        date: entry.claim.distribution.distributionDate.toISOString().slice(0, 10),
        program: program(entry.claim.distribution.program),
      }))].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)),
    };
  }, { isolationLevel: "RepeatableRead" });
}
