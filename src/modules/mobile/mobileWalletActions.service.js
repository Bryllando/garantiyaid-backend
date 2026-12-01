import prisma from "../../lib/prisma.js";
import { AppError } from "../../utils/AppError.js";
import { generateTransactionReference } from "../wallets/wallet.service.js";
import { lockMobileSession } from "./mobile.service.js";

// A beneficiary whose identity the office approved can open their own simulated wallet and send simulated
// transfers to another beneficiary's wallet. No real money moves. Credits still come only from claims that staff
// verify; the app cannot add balance by itself.

/** The number a person reads out or scans: GA- and the first 8 hex digits of the wallet id. */
export function walletNumberFor(walletId) {
  return `GA-${walletId.replaceAll("-", "").slice(0, 8).toUpperCase()}`;
}

export function maskName(firstName, lastName) {
  const mask = (value) => (value ? `${value[0]}${"*".repeat(Math.max(1, Math.min(value.length - 1, 5)))}` : "");
  return [mask(firstName?.trim()), mask(lastName?.trim())].filter(Boolean).join(" ");
}

function assertApproved(account) {
  if (!account.beneficiaryId || account.link?.identityStatus !== "APPROVED") {
    throw new AppError(403, "IDENTITY_APPROVAL_REQUIRED", "The barangay office must approve your identity before you use a wallet.");
  }
}

function serializable(operation) {
  return prisma.$transaction(operation, { isolationLevel: "Serializable" }).catch((error) => {
    if (error.code === "P2034") throw new AppError(409, "WALLET_CONCURRENT_CHANGE", "Your wallet changed at the same time. Try again.");
    throw error;
  });
}

const audit = (tx, account, action, recordId, details) => tx.auditLog.create({ data: {
  actorType: "BENEFICIARY", action, entityAffected: "WALLET_ACCOUNT", recordId,
  details: { source: "MOBILE_APP", beneficiaryId: account.beneficiaryId, simulated: true, realFundsMoved: false, ...details },
} });

/** Opens the beneficiary's simulated wallet, or returns the one they have. */
export async function createMobileWallet(session) {
  return serializable(async (tx) => {
    const account = await lockMobileSession(tx, session);
    assertApproved(account);
    const existing = await tx.walletAccount.findUnique({ where: { beneficiaryId: account.beneficiaryId } });
    if (existing) return { wallet: existing, created: false };
    const wallet = await tx.walletAccount.create({ data: { beneficiaryId: account.beneficiaryId } });
    await audit(tx, account, "MOBILE_SIMULATED_WALLET_CREATED", wallet.walletId, {});
    return { wallet, created: true };
  });
}

/** Finds an active wallet by its number. A number that matches more than one wallet is treated as unknown. */
async function walletByNumber(database, walletNumber) {
  const prefix = walletNumber.slice(3).toLowerCase();
  const rows = await database.$queryRaw`SELECT wallet_id FROM wallet_accounts
    WHERE replace(wallet_id::text, '-', '') LIKE ${`${prefix}%`} LIMIT 2`;
  if (rows.length !== 1) return null;
  const wallet = await database.walletAccount.findUnique({
    where: { walletId: rows[0].wallet_id },
    include: { beneficiary: { select: { firstName: true, lastName: true, status: true } } },
  });
  return wallet?.accountStatus === "ACTIVE" && wallet.beneficiary.status === "ACTIVE" ? wallet : null;
}

const recipientNotFound = () => new AppError(404, "RECIPIENT_NOT_FOUND", "No active wallet uses this number.");

export async function findTransferRecipient(session, walletNumber) {
  const recipient = await walletByNumber(prisma, walletNumber);
  if (!recipient) throw recipientNotFound();
  if (recipient.beneficiaryId === session.account.beneficiaryId) throw new AppError(422, "SELF_TRANSFER", "Choose another person's wallet.");
  return { walletNumber, displayName: maskName(recipient.beneficiary.firstName, recipient.beneficiary.lastName) };
}

/**
 * Moves simulated balance to another beneficiary's wallet. The request id makes a retry return the first result
 * instead of sending twice.
 */
export async function sendMobileTransfer(session, { recipientWalletNumber, amount, requestId, note }) {
  const amountString = Number(amount).toFixed(2);
  const transferGroupId = requestId;
  return serializable(async (tx) => {
    const account = await lockMobileSession(tx, session);
    assertApproved(account);
    const wallet = await tx.walletAccount.findUnique({ where: { beneficiaryId: account.beneficiaryId } });
    if (!wallet) throw new AppError(404, "WALLET_NOT_FOUND", "Create your wallet first.");
    const previous = await tx.transaction.findFirst({ where: { transferGroupId, transactionType: "SIMULATED_TRANSFER_OUT" } });
    if (previous) {
      if (previous.walletId !== wallet.walletId) throw new AppError(409, "DUPLICATE_REQUEST", "This request was already used.");
      return { transaction: previous, wallet, counterpartyWalletNumber: recipientWalletNumber, replayed: true };
    }
    if (wallet.accountStatus !== "ACTIVE") throw new AppError(403, "WALLET_INACTIVE", "This wallet is not active.");
    // Assistance reserved for a requested GCash payout cannot be sent elsewhere.
    const required = wallet.reservedPayoutAmount.plus(amountString);
    const recipient = await walletByNumber(tx, recipientWalletNumber);
    if (!recipient) throw recipientNotFound();
    if (recipient.walletId === wallet.walletId) throw new AppError(422, "SELF_TRANSFER", "Choose another person's wallet.");
    const now = new Date();
    const debited = await tx.walletAccount.updateMany({
      where: { walletId: wallet.walletId, accountStatus: "ACTIVE", balance: { gte: required.toFixed(2) } },
      data: { balance: { decrement: amountString }, lastTransactionAt: now },
    });
    if (debited.count !== 1) throw new AppError(422, "INSUFFICIENT_BALANCE", "Your simulated balance is not enough for this transfer.");
    const credited = await tx.walletAccount.update({
      where: { walletId: recipient.walletId },
      data: { balance: { increment: amountString }, lastTransactionAt: now },
    });
    const source = await tx.walletAccount.findUniqueOrThrow({ where: { walletId: wallet.walletId } });
    const description = note || "Simulated wallet-to-wallet transfer from the mobile app.";
    const sent = await tx.transaction.create({ data: {
      walletId: wallet.walletId, beneficiaryId: account.beneficiaryId, amount: amountString,
      transactionType: "SIMULATED_TRANSFER_OUT", referenceNo: generateTransactionReference("XFER-OUT"), status: "COMPLETED",
      balanceBefore: wallet.balance, balanceAfter: source.balance, transferGroupId, description,
    } });
    await tx.transaction.create({ data: {
      walletId: recipient.walletId, beneficiaryId: recipient.beneficiaryId, amount: amountString,
      transactionType: "SIMULATED_TRANSFER_IN", referenceNo: generateTransactionReference("XFER-IN"), status: "COMPLETED",
      balanceBefore: recipient.balance, balanceAfter: credited.balance, transferGroupId, description,
    } });
    await audit(tx, account, "MOBILE_SIMULATED_TRANSFER_COMPLETED", sent.transactionId, {
      transferGroupId, sourceWalletId: wallet.walletId, recipientWalletId: recipient.walletId, amount: amountString,
    });
    return { transaction: sent, wallet: source, counterpartyWalletNumber: recipientWalletNumber, recipientBeneficiaryId: recipient.beneficiaryId, replayed: false };
  });
}

export function mobileWalletSummary(wallet) {
  return {
    id: wallet.walletId, walletNumber: walletNumberFor(wallet.walletId), simulated: true,
    balance: Number(wallet.balance), currency: wallet.currency, status: wallet.accountStatus.toLowerCase(),
    availableBalance: Number(wallet.balance) - Number(wallet.reservedPayoutAmount ?? 0),
    reservedPayoutAmount: Number(wallet.reservedPayoutAmount ?? 0),
    lastTransactionAt: wallet.lastTransactionAt?.toISOString() ?? null,
  };
}

export function mobileTransferEntry(transaction, counterpartyWalletNumber) {
  const signed = transaction.transactionType === "SIMULATED_TRANSFER_OUT" ? -Number(transaction.amount) : Number(transaction.amount);
  return {
    id: transaction.transactionId, claimId: null, amount: signed, type: transaction.transactionType.toLowerCase(),
    reference: transaction.referenceNo, status: transaction.status.toLowerCase(), createdAt: transaction.createdAt.toISOString(),
    claimStatus: null, claimedAt: null, date: transaction.createdAt.toISOString().slice(0, 10), simulated: true,
    counterpartyWalletNumber: counterpartyWalletNumber ?? null, note: transaction.description ?? null, program: null,
  };
}
