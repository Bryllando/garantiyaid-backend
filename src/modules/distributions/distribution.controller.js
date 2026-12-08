import prisma from "../../lib/prisma.js";
import { isOfficeStaff } from "../offices/office.policy.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { AppError } from "../../utils/AppError.js";
import { clientIpAddress } from "../../utils/clientIp.js";
import {
  assertDistributionManageAllowed,
  assertDistributionReadAllowed,
  distributionAccessWhere,
  resolveDistributionListBarangay,
} from "./distribution.policy.js";
import {
  assertActiveDistributionBarangay,
  assertActiveDistributionProgram,
  assertDistributionConfigurationValid,
  assertDistributionWindowNotEnded,
  assertDistributionDraft,
  assertDistributionTransition,
  assertNoDistributionOverlap,
  distributionSelect,
  distributionToResponse,
  getDistributionOrThrow,
} from "./distribution.service.js";
import { assertDistributionScheduleFieldsUnlocked, DISTRIBUTION_SCHEDULE_FIELDS } from "./distributionSlot.service.js";
import { assertDistributionAllocationFieldsUnlocked } from "./distributionAllocation.service.js";
import { distributionReconciliation } from "./distributionReconciliation.service.js";
import { publishDistributionUpdated } from "../../realtime/publishers.js";
import { prepareAssistantApproval, executeAssistantApproval } from "../../utils/assistantApproval.js";

async function runDistributionTransaction(operation) {
  try {
    return await prisma.$transaction(operation, { isolationLevel: "Serializable" });
  } catch (error) {
    if (error.code === "P2034") {
      throw new AppError(
        409,
        "DISTRIBUTION_CONCURRENT_CHANGE",
        "Distribution event data changed concurrently. Refresh and try again.",
      );
    }

    throw error;
  }
}

async function insertDistribution(req, tx) {
    await assertActiveDistributionProgram(req.validatedBody.programId, tx);
    await assertActiveDistributionBarangay(req.validatedBody.barangayId, tx);
    await assertNoDistributionOverlap(req.validatedBody, tx);

    const createdDistribution = await tx.distribution.create({
      data: {
        ...req.validatedBody,
        createdById: req.auth.userId,
        status: "DRAFT",
      },
      select: {
        distributionId: true,
        programId: true,
        barangayId: true,
        distributionDate: true,
        status: true,
      },
    });

    await tx.auditLog.create({
      data: {
        userId: req.auth.userId,
        action: "DISTRIBUTION_CREATED",
        entityAffected: "DISTRIBUTION",
        recordId: createdDistribution.distributionId,
        ipAddress: clientIpAddress(req),
        details: {
          programId: createdDistribution.programId,
          barangayId: createdDistribution.barangayId,
          distributionDate: createdDistribution.distributionDate.toISOString().slice(0, 10),
          deliveryMode: req.validatedBody.deliveryMode,
          status: createdDistribution.status,
          ...(req.assistantApprovalId ? { assistantApprovalId: req.assistantApprovalId } : {}),
        },
      },
    });

    return createdDistribution.distributionId;
}

export const createDistribution = asyncHandler(async (req, res) => {
  assertDistributionManageAllowed(req.staffUser);
  assertDistributionConfigurationValid(req.validatedBody);
  assertDistributionWindowNotEnded(req.validatedBody);
  const distributionId = await runDistributionTransaction((tx) => insertDistribution(req, tx));
  const distribution = await prisma.distribution.findUniqueOrThrow({
    where: { distributionId },
    select: distributionSelect,
  });
  await publishDistributionUpdated(distribution, "CREATED");

  res.status(201).json({
    success: true,
    data: { distribution: distributionToResponse(distribution) },
  });
});

export const confirmAssistantDistribution = asyncHandler(async (req, res) => {
  assertDistributionManageAllowed(req.staffUser);
  const { approvalId, confirmed, ...payload } = req.validatedBody;
  const result = await executeAssistantApproval(req, "ASSISTANT_DISTRIBUTION_DRAFT", payload, async (tx) => {
    assertDistributionConfigurationValid(payload);
    assertDistributionWindowNotEnded(payload);
    const distributionId = await insertDistribution({ ...req, validatedBody: payload, assistantApprovalId: approvalId }, tx);
    const distribution = await tx.distribution.findUniqueOrThrow({ where: { distributionId }, select: distributionSelect });
    return { responseStatus: 201, responseBody: { success: true, data: { distribution: distributionToResponse(distribution) } } };
  });
  if (!result.replayed) await publishDistributionUpdated(result.responseBody.data.distribution, "CREATED");
  res.set("Idempotency-Replayed", String(result.replayed));
  return res.status(result.responseStatus).json(result.responseBody);
});

export const previewAssistantDistribution = asyncHandler(async (req, res) => {
  assertDistributionManageAllowed(req.staffUser);
  assertDistributionConfigurationValid(req.validatedBody);
  assertDistributionWindowNotEnded(req.validatedBody);
  await Promise.all([
    assertActiveDistributionProgram(req.validatedBody.programId),
    assertActiveDistributionBarangay(req.validatedBody.barangayId),
    assertNoDistributionOverlap(req.validatedBody),
  ]);
  const approval = await prepareAssistantApproval(req.auth.userId, "ASSISTANT_DISTRIBUTION_DRAFT", req.validatedBody);

  res.status(200).json({
    success: true,
    data: {
      conflictFree: true,
      draftOnly: true,
      checkedAt: new Date().toISOString(),
      ...approval,
      message: "The event configuration is valid and has no current Barangay time conflict. Confirmation creates a draft only.",
    },
  });
});

export const listDistributions = asyncHandler(async (req, res) => {
  if (!isOfficeStaff(req.staffUser)) assertDistributionReadAllowed(req.staffUser);
  const {
    page,
    pageSize,
    search,
    programId,
    barangayId,
    status,
    currentOnly,
    excludeCancelled,
    dateFrom,
    dateTo,
  } = req.validatedQuery;
  const recentlyClosed = status === "RECENTLY_CLOSED";
  const now = new Date();
  const statusFilter = recentlyClosed ? "CLOSED" : status ?? (currentOnly === "true"
    ? { in: ["DRAFT", "OPEN"] }
    : excludeCancelled === "true" ? { not: "CANCELLED" } : undefined);
  const scopedBarangayId = resolveDistributionListBarangay(req.staffUser, barangayId);
  const where = {
    ...distributionAccessWhere(req.staffUser),
    ...(search ? { OR: [
      { title: { contains: search, mode: "insensitive" } },
      { location: { contains: search, mode: "insensitive" } },
    ] } : {}),
    ...(programId ? { programId } : {}),
    ...(scopedBarangayId ? { barangayId: scopedBarangayId } : {}),
    ...(statusFilter && { status: statusFilter }),
    ...(recentlyClosed && { closedAt: { gte: new Date(now.getTime() - 30 * 86400000), lte: now } }),
    ...(dateFrom || dateTo ? {
      distributionDate: {
        ...(dateFrom ? { gte: dateFrom } : {}),
        ...(dateTo ? { lte: dateTo } : {}),
      },
    } : {}),
  };

  const [distributions, total] = await Promise.all([
    prisma.distribution.findMany({
      where,
      select: distributionSelect,
      orderBy: [
        ...(recentlyClosed ? [{ closedAt: "desc" }] : []),
        { distributionDate: "desc" },
        { startTime: "asc" },
        { distributionId: "asc" },
      ],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.distribution.count({ where }),
  ]);

  res.status(200).json({
    success: true,
    data: {
      distributions: distributions.map((distribution) => distributionToResponse(distribution)),
      pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
    },
  });
});

export const getDistribution = asyncHandler(async (req, res) => {
  if (!isOfficeStaff(req.staffUser)) assertDistributionReadAllowed(req.staffUser);
  const distribution = await getDistributionOrThrow(
    req.validatedParams.distributionId,
    req.staffUser,
  );

  res.status(200).json({
    success: true,
    data: { distribution: distributionToResponse(distribution) },
  });
});

export const updateDistribution = asyncHandler(async (req, res) => {
  assertDistributionManageAllowed(req.staffUser);
  const existingDistribution = await getDistributionOrThrow(
    req.validatedParams.distributionId,
    req.staffUser,
  );
  assertDistributionDraft(existingDistribution);
  if (req.validatedBody.deliveryMode === "SIMULATED_WALLET" && existingDistribution.deliveryMode !== "SIMULATED_WALLET") {
    throw new AppError(422, "LEGACY_DELIVERY_MODE", "Choose physical cash pickup or goods pickup.");
  }
  const nextDistribution = { ...existingDistribution, ...req.validatedBody };
  assertDistributionConfigurationValid(nextDistribution);
  const updatesSchedule = DISTRIBUTION_SCHEDULE_FIELDS.some(field => Object.hasOwn(req.validatedBody, field));
  // Package edits must remain possible when later sessions are still upcoming.
  if (updatesSchedule) {
    assertDistributionWindowNotEnded(nextDistribution);
  }

  const distributionId = await runDistributionTransaction(async (tx) => {
    await assertDistributionScheduleFieldsUnlocked(
      req.validatedBody,
      existingDistribution.distributionId,
      tx,
    );
    await assertDistributionAllocationFieldsUnlocked(
      req.validatedBody,
      existingDistribution.distributionId,
      tx,
    );
    await assertActiveDistributionProgram(nextDistribution.programId, tx);
    await assertActiveDistributionBarangay(nextDistribution.barangayId, tx);
    if (updatesSchedule || nextDistribution.barangayId !== existingDistribution.barangayId) {
      await assertNoDistributionOverlap(nextDistribution, tx);
    }

    const update = await tx.distribution.updateMany({
      where: {
        distributionId: existingDistribution.distributionId,
        status: "DRAFT",
      },
      data: req.validatedBody,
    });

    if (update.count !== 1) {
      throw new AppError(
        409,
        "DISTRIBUTION_STATUS_CHANGED",
        "Distribution event status changed while this request was being processed. Refresh and try again.",
      );
    }

    await tx.auditLog.create({
      data: {
        userId: req.auth.userId,
        action: "DISTRIBUTION_UPDATED",
        entityAffected: "DISTRIBUTION",
        recordId: existingDistribution.distributionId,
        ipAddress: clientIpAddress(req),
        details: { changedFields: Object.keys(req.validatedBody) },
      },
    });

    return existingDistribution.distributionId;
  });
  const distribution = await prisma.distribution.findUniqueOrThrow({
    where: { distributionId },
    select: distributionSelect,
  });
  await publishDistributionUpdated(distribution, "UPDATED");

  res.status(200).json({
    success: true,
    data: { distribution: distributionToResponse(distribution) },
  });
});

export const cancelDistribution = asyncHandler(async (req, res) => {
  assertDistributionManageAllowed(req.staffUser);
  const existingDistribution = await getDistributionOrThrow(
    req.validatedParams.distributionId,
    req.staffUser,
  );
  assertDistributionTransition(existingDistribution, "CANCELLED");

  const distributionId = await runDistributionTransaction(async (tx) => {
    const transition = await tx.distribution.updateMany({
      where: {
        distributionId: existingDistribution.distributionId,
        status: existingDistribution.status,
      },
      data: { status: "CANCELLED" },
    });

    if (transition.count !== 1) {
      throw new AppError(
        409,
        "DISTRIBUTION_STATUS_CHANGED",
        "Distribution event status changed while this request was being processed. Refresh and try again.",
      );
    }

    const closedSlots = await tx.distributionSlot.updateMany({
      where: {
        distributionId: existingDistribution.distributionId,
        slotStatus: { not: "CLOSED" },
      },
      data: { slotStatus: "CLOSED" },
    });
    const cancelledAllocations = await tx.distributionAllocation.updateMany({
      where: {
        distributionId: existingDistribution.distributionId,
        allocationStatus: { in: ["PENDING", "ALLOCATED"] },
      },
      data: { allocationStatus: "CANCELLED" },
    });
    const cancelledSchedules = await tx.schedule.updateMany({
      where: {
        distributionId: existingDistribution.distributionId,
        status: { not: "CANCELLED" },
      },
      data: { status: "CANCELLED" },
    });

    await tx.auditLog.create({
      data: {
        userId: req.auth.userId,
        action: "DISTRIBUTION_CANCELLED",
        entityAffected: "DISTRIBUTION",
        recordId: existingDistribution.distributionId,
        ipAddress: clientIpAddress(req),
        details: {
          previousStatus: existingDistribution.status,
          status: "CANCELLED",
          closedSlotCount: closedSlots.count,
          cancelledAllocationCount: cancelledAllocations.count,
          cancelledScheduleCount: cancelledSchedules.count,
        },
      },
    });

    if (closedSlots.count > 0) {
      await tx.auditLog.create({
        data: {
          userId: req.auth.userId,
          action: "DISTRIBUTION_SLOTS_CLOSED_ON_CANCELLATION",
          entityAffected: "DISTRIBUTION_SLOT",
          recordId: existingDistribution.distributionId,
          ipAddress: clientIpAddress(req),
          details: { closedSlotCount: closedSlots.count },
        },
      });
    }

    if (cancelledAllocations.count > 0) {
      await tx.auditLog.create({
        data: {
          userId: req.auth.userId,
          action: "DISTRIBUTION_ALLOCATIONS_CANCELLED_ON_EVENT_CANCELLATION",
          entityAffected: "DISTRIBUTION_ALLOCATION",
          recordId: existingDistribution.distributionId,
          ipAddress: clientIpAddress(req),
          details: { cancelledAllocationCount: cancelledAllocations.count },
        },
      });
    }

    if (cancelledSchedules.count > 0) {
      await tx.auditLog.create({
        data: {
          userId: req.auth.userId,
          action: "DISTRIBUTION_SCHEDULES_CANCELLED_ON_EVENT_CANCELLATION",
          entityAffected: "SCHEDULE",
          recordId: existingDistribution.distributionId,
          ipAddress: clientIpAddress(req),
          details: { cancelledScheduleCount: cancelledSchedules.count },
        },
      });
    }

    return existingDistribution.distributionId;
  });
  const distribution = await prisma.distribution.findUniqueOrThrow({
    where: { distributionId },
    select: distributionSelect,
  });
  await publishDistributionUpdated(distribution, "CANCELLED");

  res.status(200).json({
    success: true,
    data: { distribution: distributionToResponse(distribution) },
  });
});

export const closeDistribution = asyncHandler(async (req, res) => {
  assertDistributionManageAllowed(req.staffUser);
  const { distributionId } = req.validatedParams;
  const changed = await runDistributionTransaction(async (tx) => {
    const distribution = await getDistributionOrThrow(distributionId, req.staffUser, tx);
    // A lost response can be retried without rewriting the original closure evidence.
    if (distribution.status === "CLOSED") return false;
    assertDistributionTransition(distribution, "CLOSED");
    const now = new Date();
    const reconciliation = await distributionReconciliation(distribution, tx, now);
    if (!reconciliation.readyToClose) {
      throw new AppError(409, "DISTRIBUTION_NOT_RECONCILED", "Refresh event review and resolve the listed findings before closing.", { reconciliation });
    }
    const transition = await tx.distribution.updateMany({
      where: { distributionId, status: "OPEN" }, data: { status: "CLOSED", closedAt: now },
    });
    if (transition.count !== 1) throw new AppError(409, "DISTRIBUTION_STATUS_CHANGED", "The event changed while closing. Refresh and review its current status.");
    const missed = await tx.schedule.updateMany({
      where: { distributionId, status: "SCHEDULED", claim: null, slot: { slotEnd: { lte: now } } },
      data: { status: "MISSED" },
    });
    const slots = await tx.distributionSlot.updateMany({ where: { distributionId, slotStatus: { not: "CLOSED" } }, data: { slotStatus: "CLOSED" } });
    const credentials = await tx.qrToken.updateMany({ where: { distributionId, qrStatus: "ACTIVE" }, data: { qrStatus: "REVOKED" } });
    await tx.auditLog.create({ data: {
      userId: req.auth.userId, action: "DISTRIBUTION_CLOSED", entityAffected: "DISTRIBUTION", recordId: distributionId, ipAddress: clientIpAddress(req),
      createdAt: now,
      details: { previousStatus: "OPEN", status: "CLOSED", notes: req.validatedBody.notes, missedScheduleCount: missed.count, closedSlotCount: slots.count, revokedCredentialCount: credentials.count, reconciliation },
    } });
    return true;
  });
  const distribution = await getDistributionOrThrow(distributionId, req.staffUser);
  if (changed) await publishDistributionUpdated(distribution, "CLOSED");
  return res.status(200).json({ success: true, data: { distribution: distributionToResponse(distribution) } });
});
