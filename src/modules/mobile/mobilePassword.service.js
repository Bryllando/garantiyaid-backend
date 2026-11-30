import bcrypt from "bcrypt";
import prisma from "../../lib/prisma.js";
import { AppError } from "../../utils/AppError.js";
import {
  assertMobileOtpPurpose, consumeMobileOtp, findMobileAccount, issueMobileSession, lockMobileAccount, lockMobileSession,
  mobileProfile, requestMobileOtp, requireMobileAuth,
} from "./mobile.service.js";

// A beneficiary may add a password after verifying the number with a texted code, then sign in with either.
// A forgotten password is replaced with a new code; changing or resetting it signs out the other phones.

const ROUNDS = 12;
const LOCK_AFTER = 5;
const LOCK_MS = 15 * 60_000;
// Compared when no account or password exists, so a wrong number takes as long as a wrong password.
const DUMMY_HASH = bcrypt.hashSync("garantiyaid-unused-password", ROUNDS);
const invalid = () => new AppError(401, "INVALID_CREDENTIALS", "The mobile number or password is incorrect.");

export async function loginMobileWithPassword({ contactNumber, password }) {
  requireMobileAuth();
  const candidate = await prisma.beneficiaryMobileAccount.findUnique({
    where: { contactNumber, verifiedAt: { not: null }, passwordHash: { not: null } },
    select: { accountId: true },
  });
  if (!candidate) {
    await bcrypt.compare(password, DUMMY_HASH);
    throw invalid();
  }
  const { accountId } = candidate;
  const result = await prisma.$transaction(async (tx) => {
    const account = await lockMobileAccount(tx, accountId);
    if (account.passwordLockedUntil && account.passwordLockedUntil > new Date()) {
      throw new AppError(429, "TOO_MANY_ATTEMPTS", "Too many incorrect passwords. Wait 15 minutes or reset your password.");
    }
    const matches = await bcrypt.compare(password, account.passwordHash ?? DUMMY_HASH);
    if (!account.verifiedAt || !account.passwordHash) return { error: "invalid" };
    if (!matches) {
      const failed = account.failedPasswordAttempts + 1;
      await tx.beneficiaryMobileAccount.update({ where: { accountId }, data: failed >= LOCK_AFTER
        ? { failedPasswordAttempts: 0, passwordLockedUntil: new Date(Date.now() + LOCK_MS) }
        : { failedPasswordAttempts: failed } });
      // Return then throw after commit so the failed attempt is counted.
      return { error: failed >= LOCK_AFTER ? "locked" : "invalid" };
    }
    assertMobileOtpPurpose(account, "login");
    if (account.failedPasswordAttempts || account.passwordLockedUntil) {
      await tx.beneficiaryMobileAccount.update({ where: { accountId }, data: { failedPasswordAttempts: 0, passwordLockedUntil: null } });
    }
    return issueMobileSession(tx, account, "MOBILE_PASSWORD_AUTHENTICATED");
  });
  if (result.error === "locked") throw new AppError(429, "TOO_MANY_ATTEMPTS", "Too many incorrect passwords. Wait 15 minutes or reset your password.");
  if (result.error) throw invalid();
  return result;
}

/** Sets the first password, or changes it with the current one. Other sessions of the account end. */
export async function setMobilePassword(session, { currentPassword, newPassword }) {
  const hash = await bcrypt.hash(newPassword, ROUNDS);
  return prisma.$transaction(async (tx) => {
    const account = await lockMobileSession(tx, session);
    if (account.passwordHash) {
      if (!currentPassword) throw new AppError(400, "CURRENT_PASSWORD_REQUIRED", "Enter your current password.");
      if (!await bcrypt.compare(currentPassword, account.passwordHash)) throw new AppError(401, "INVALID_CURRENT_PASSWORD", "The current password is incorrect.");
    }
    await tx.beneficiaryMobileAccount.update({ where: { accountId: account.accountId },
      data: { passwordHash: hash, failedPasswordAttempts: 0, passwordLockedUntil: null } });
    await tx.beneficiaryMobileSession.updateMany({ where: { accountId: account.accountId, revokedAt: null, sessionId: { not: session.sessionId } },
      data: { revokedAt: new Date() } });
    await tx.auditLog.create({ data: { actorType: "BENEFICIARY", action: account.passwordHash ? "MOBILE_PASSWORD_CHANGED" : "MOBILE_PASSWORD_SET",
      entityAffected: "MOBILE_LOGIN", recordId: account.accountId, details: { source: "MOBILE_APP" } } });
    return mobileProfile({ ...account, passwordHash: hash });
  });
}

/** Texts a code that lets the owner of the number choose a new password. */
export function requestMobilePasswordReset({ contactNumber }) {
  return requestMobileOtp({ contactNumber, purpose: "reset" });
}

export async function resetMobilePassword({ contactNumber, code, newPassword }) {
  const hash = await bcrypt.hash(newPassword, ROUNDS);
  const { accountId } = await findMobileAccount(contactNumber);
  const result = await prisma.$transaction(async (tx) => {
    const account = await lockMobileAccount(tx, accountId);
    assertMobileOtpPurpose(account, "reset");
    if (!await consumeMobileOtp(tx, accountId, "reset", code)) return { error: true };
    await tx.beneficiaryMobileAccount.update({ where: { accountId }, data: { passwordHash: hash, failedPasswordAttempts: 0, passwordLockedUntil: null } });
    await tx.beneficiaryMobileSession.updateMany({ where: { accountId, revokedAt: null }, data: { revokedAt: new Date() } });
    await tx.auditLog.create({ data: { actorType: "BENEFICIARY", action: "MOBILE_PASSWORD_RESET", entityAffected: "MOBILE_LOGIN",
      recordId: accountId, details: { source: "MOBILE_APP" } } });
    return { passwordReset: true };
  });
  if (result.error) throw new AppError(400, "OTP_INCORRECT", "The verification code is incorrect.");
  return result;
}
