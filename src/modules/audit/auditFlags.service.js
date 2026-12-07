import prisma from "../../lib/prisma.js";
import { philippineDate } from "../../lib/philippine-date.js";
import { AppError } from "../../utils/AppError.js";
import { auditLogPublicSelect, sanitizeAuditLog } from "./audit.service.js";

export const allocationFlagAction = "AUDIT_ALLOCATION_CANCELLATIONS_FLAGGED";
const reviewAction = "AUDIT_FLAG_REVIEWED";
const cancellationAction = "DISTRIBUTION_ALLOCATION_CANCELLED";
const threshold = 3;

export async function flagAllocationCancellations(tx, distribution, now) {
  const date = philippineDate(now);
  const start = new Date(`${date}T00:00:00+08:00`);
  const createdAt = { gte: start, lt: new Date(start.getTime() + 86_400_000) };
  const count = await tx.auditLog.count({
    where: { action: cancellationAction, details: { path: ["distributionId"], equals: distribution.distributionId }, createdAt },
  });
  if (count < threshold) return;

  const flag = await tx.auditLog.findFirst({
    where: { action: allocationFlagAction, entityAffected: "DISTRIBUTION", recordId: distribution.distributionId, createdAt },
    select: { auditId: true },
  });
  if (flag) return;
  await tx.auditLog.create({ data: {
    actorType: "SYSTEM",
    action: allocationFlagAction,
    entityAffected: "DISTRIBUTION",
    recordId: distribution.distributionId,
    createdAt: now,
    details: { distributionTitle: distribution.title, date, cancellationCount: count, threshold },
  } });
}

export async function withAuditFlagReviews(logs) {
  const flagIds = logs.filter(log => log.action === allocationFlagAction).map(log => log.auditId);
  if (!flagIds.length) return logs;

  const reviews = await prisma.auditLog.findMany({
    where: { action: reviewAction, entityAffected: "AUDIT_FLAG", recordId: { in: flagIds } },
    select: auditLogPublicSelect,
  });
  const byFlag = new Map(reviews.map(review => [review.recordId, sanitizeAuditLog(review)]));
  return logs.map(log => log.action === allocationFlagAction ? { ...log, flagReview: byFlag.get(log.auditId) ?? null } : log);
}

export async function reviewAuditFlag({ auditId, outcome, notes, userId, ipAddress }) {
  try {
    return await prisma.$transaction(async (tx) => {
      const flag = await tx.auditLog.findFirst({
        where: { auditId, action: allocationFlagAction, entityAffected: "DISTRIBUTION" },
        select: { recordId: true },
      });
      if (!flag) throw new AppError(404, "AUDIT_FLAG_NOT_FOUND", "Audit review flag was not found.");

      const where = { action: reviewAction, entityAffected: "AUDIT_FLAG", recordId: auditId };
      const existing = await tx.auditLog.findFirst({ where, select: auditLogPublicSelect });
      if (existing) {
        if (existing.userId === userId && existing.details?.outcome === outcome && existing.details?.notes === notes) return sanitizeAuditLog(existing);
        throw new AppError(409, "AUDIT_FLAG_ALREADY_REVIEWED", "This flag already has a review. Reopen it to read the recorded result.");
      }

      const review = await tx.auditLog.create({
        data: { ...where, userId, ipAddress, details: { distributionId: flag.recordId, outcome, notes } },
        select: auditLogPublicSelect,
      });
      return sanitizeAuditLog(review);
    }, { isolationLevel: "Serializable" });
  } catch (error) {
    if (error.code === "P2034") throw new AppError(409, "AUDIT_FLAG_CONCURRENT_REVIEW", "The flag changed while saving. Refresh and check the latest review.");
    throw error;
  }
}
