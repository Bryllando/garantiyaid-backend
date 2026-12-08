import prisma from "../../lib/prisma.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { assertAuditLogReadAllowed } from "./audit.policy.js";
import { clientIpAddress } from "../../utils/clientIp.js";
import { reviewAuditFlag, withAuditFlagReviews } from "./auditFlags.service.js";
import {
  auditLogPublicSelect,
  resolveAuditLogWhere,
  getAuditLogOrThrow,
  sanitizeAuditLog,
  getAuditExport,
  writeAuditLog,
} from "./audit.service.js";

export const listAuditLogs = asyncHandler(async (req, res) => {
  assertAuditLogReadAllowed(req.staffUser);
  const { page, pageSize, ...filters } = req.validatedQuery;
  const where = await resolveAuditLogWhere(filters, prisma, req.staffUser);

  const [auditLogs, total] = await Promise.all([
    prisma.auditLog.findMany({
      where,
      select: auditLogPublicSelect,
      orderBy: [{ createdAt: "desc" }, { auditId: "desc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.auditLog.count({ where }),
  ]);

  res.status(200).json({
    success: true,
    data: {
      auditLogs: await withAuditFlagReviews(auditLogs.map(sanitizeAuditLog)),
      pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
    },
  });
});

export const getAuditLog = asyncHandler(async (req, res) => {
  assertAuditLogReadAllowed(req.staffUser);
  const [auditLog] = await withAuditFlagReviews([await getAuditLogOrThrow(req.validatedParams.auditId, req.staffUser)]);

  res.status(200).json({ success: true, data: { auditLog } });
});

export const exportAuditLogs = asyncHandler(async (req, res) => {
  assertAuditLogReadAllowed(req.staffUser);
  const { page, pageSize, ...filters } = req.validatedQuery;
  const exported = await getAuditExport(filters, prisma, req.staffUser);
  const { staffSearch, beneficiarySearch, distributionSearch, ...coverage } = filters;
  await writeAuditLog({ userId: req.auth.userId, action: "AUDIT_LOG_PDF_DATA_EXPORTED", entityAffected: "REPORT", details: { format: "PDF", rowCount: exported.total, filters: { ...coverage, staffFilterApplied: Boolean(staffSearch), beneficiaryFilterApplied: Boolean(beneficiarySearch), distributionFilterApplied: Boolean(distributionSearch), dateFrom: filters.dateFrom?.toISOString() ?? null, dateTo: filters.dateTo?.toISOString() ?? null } } });
  exported.auditLogs = await withAuditFlagReviews(exported.auditLogs);
  res.status(200).json({ success: true, data: exported });
});

export const recordAuditFlagReview = asyncHandler(async (req, res) => {
  const review = await reviewAuditFlag({
    auditId: req.validatedParams.auditId,
    ...req.validatedBody,
    userId: req.auth.userId,
    ipAddress: clientIpAddress(req),
  });
  res.status(200).json({ success: true, data: { review } });
});
