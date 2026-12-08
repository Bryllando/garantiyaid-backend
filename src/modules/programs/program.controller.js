import prisma from "../../lib/prisma.js";
import generated from "../../generated/prisma/index.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { AppError } from "../../utils/AppError.js";
import { clientIpAddress } from "../../utils/clientIp.js";
import { buildAuditChanges } from "../audit/audit.service.js";
import { programOwnershipWhere } from "../offices/office.policy.js";
import { philippineDate } from "../../lib/philippine-date.js";
import { publishBeneficiaryEvent } from "../../realtime/socket.js";
import { ELIGIBILITY_STATUSES, evaluateEnrollmentEligibility } from "../enrollments/enrollmentEligibility.service.js";
import { assertRequiredDocuments, enrollmentApplicationDate, openProgramEnrollmentWhere, programAcceptsEnrollment } from "../enrollments/enrollment.service.js";
import { activeProgramAllocatedAmount, committedProgramAmounts } from "../distributions/distributionAllocation.service.js";
import { PROGRAM_MANAGE_ROLES } from "./program.policy.js";
import {
  assertProgramCriteriaValid,
  assertProgramDetailsValid,
  assertProgramDraft,
  assertProgramTransition,
  getProgramOrThrow,
  programCriterionSelect,
  programSelect,
  programDocumentData,
} from "./program.service.js";

const { Decimal } = generated.Prisma;
const fundingAction = "PROGRAM_FUNDING_ADDED";

function withProgramAvailability(program, committed, today) {
  const remaining = program.budgetAmount == null ? null : new Decimal(program.budgetAmount).minus(committed);
  return { ...program,
    acceptingApplications: programAcceptsEnrollment(program, today),
    committedAmount: new Decimal(committed).toFixed(2),
    remainingAmount: remaining?.toFixed(2) ?? null,
  };
}

async function runProgramTransaction(operation) {
  try {
    return await prisma.$transaction(operation, { isolationLevel: "Serializable" });
  } catch (error) {
    if (error?.code === "P2034") {
      throw new AppError(
        409,
        "PROGRAM_CONCURRENT_CHANGE",
        "The program changed while this request was being processed. Refresh and try again.",
      );
    }
    throw error;
  }
}

async function publishProgramUpdateIfChanged(program, previous) {
  if (program.programName === previous.programName && program.programCode === previous.programCode
    && program.status === previous.status && program.applicationsPaused === previous.applicationsPaused) return;

  try {
    const enrollments = await prisma.enrollment.findMany({
      where: { programId: program.programId, status: "APPROVED" },
      select: { beneficiaryId: true },
    });
    for (const { beneficiaryId } of enrollments) {
      publishBeneficiaryEvent(beneficiaryId, { type: "PROGRAM_UPDATED" });
    }
  } catch (error) {
    console.warn({ event: "PROGRAM_MOBILE_REFRESH_FAILED", programId: program.programId, errorName: error?.name, errorCode: error?.code });
  }
}

export const createProgram = asyncHandler(async (req, res) => {
  const { criteria, ...fields } = req.validatedBody;
  const data = programDocumentData(fields);
  assertProgramDetailsValid(data);

  const program = await prisma.$transaction(async (tx) => {
    const validatedCriteria = await assertProgramCriteriaValid(criteria, tx);
    const createdProgram = await tx.program.create({
      data: {
        ...data,
        requiredDocumentTypes: req.validatedBody.requiredDocumentTypes ?? [],
        createdById: req.auth.userId,
        criteria: { create: validatedCriteria },
      },
      select: programSelect,
    });

    await tx.auditLog.create({
      data: {
        userId: req.auth.userId,
        action: "PROGRAM_CREATED",
        entityAffected: "PROGRAM",
        recordId: createdProgram.programId,
        ipAddress: clientIpAddress(req),
        details: { programCode: createdProgram.programCode, status: createdProgram.status, criterionCount: validatedCriteria.length },
      },
    });

    return createdProgram;
  });

  res.status(201).json({ success: true, data: { program } });
});

export const listPrograms = asyncHandler(async (req, res) => {
  const { page, pageSize, status, search, officeId, acceptingApplications } = req.validatedQuery;
  const ownership = programOwnershipWhere(req.staffUser);
  const where = {
    ...ownership,
    ...(officeId && !Object.hasOwn(ownership, "officeId") ? { officeId } : {}),
    status: status ?? { not: "ARCHIVED" },
    ...(acceptingApplications ? { AND: [openProgramEnrollmentWhere()] } : {}),
    ...(search ? {
      OR: [
        { programName: { contains: search, mode: "insensitive" } },
        { programCode: { contains: search, mode: "insensitive" } },
        { programType: { contains: search, mode: "insensitive" } },
      ],
    } : {}),
  };

  const [programs, total] = await Promise.all([
    prisma.program.findMany({
      where,
      select: programSelect,
      orderBy: [{ createdAt: "desc" }, { programId: "asc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.program.count({ where }),
  ]);

  const committed = await committedProgramAmounts(programs.map(program => program.programId));
  const today = enrollmentApplicationDate();
  res.status(200).json({
    success: true,
    data: {
      programs: programs.map(program => withProgramAvailability(program, committed.get(program.programId) ?? 0, today)),
      pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
    },
  });
});

export const getProgram = asyncHandler(async (req, res) => {
  const program = await getProgramOrThrow(req.validatedParams.programId, req.staffUser);
  const [committed, fundingHistory] = await Promise.all([
    activeProgramAllocatedAmount(program.programId),
    PROGRAM_MANAGE_ROLES.includes(req.staffUser.role) ? prisma.auditLog.findMany({
      where: { entityAffected: "PROGRAM", recordId: program.programId, action: fundingAction },
      select: { auditId: true, details: true, createdAt: true, user: { select: { fullName: true } } },
      orderBy: [{ createdAt: "desc" }, { auditId: "desc" }], take: 10,
    }) : [],
  ]);
  res.status(200).json({ success: true, data: { program: {
    ...withProgramAvailability(program, committed, enrollmentApplicationDate()), fundingHistory,
  } } });
});

export const addProgramFunding = asyncHandler(async (req, res) => {
  const { programId } = req.validatedParams;
  const { amount, reference, requestId } = req.validatedBody;
  const addition = new Decimal(amount);
  const recordFunding = () => runProgramTransaction(async (tx) => {
    const existing = await getProgramOrThrow(programId, req.staffUser, tx);
    const recorded = await tx.auditLog.findUnique({ where: { auditId: requestId }, select: { action: true, recordId: true, details: true } });
    if (recorded) {
      if (recorded.action !== fundingAction || recorded.recordId !== programId || recorded.details.amount !== addition.toFixed(2) || recorded.details.reference !== reference) {
        throw new AppError(409, "FUNDING_REQUEST_REUSED", "This funding submission was already used with different details.");
      }
      return existing;
    }
    const fundingCancelledProgram = existing.status === "CANCELLED" && req.staffUser.role === "SYSTEM_ADMIN";
    if (!["ACTIVE", "CLOSED"].includes(existing.status) && !fundingCancelledProgram) {
      throw new AppError(409, "PROGRAM_FUNDING_UNAVAILABLE", "Funding can be recorded for active or closed programs. A System Administrator can also add approved funding before reopening a cancelled program.");
    }
    const budget = new Decimal(existing.budgetAmount ?? 0);
    const total = budget.plus(addition);
    if (total.gt("999999999999.99")) throw new AppError(400, "PROGRAM_BUDGET_LIMIT", "Total program funding exceeds the supported limit.");
    const program = await tx.program.update({ where: { programId }, data: { budgetAmount: total }, select: programSelect });
    await tx.auditLog.create({ data: {
      auditId: requestId, userId: req.auth.userId, action: fundingAction, entityAffected: "PROGRAM", recordId: programId,
      ipAddress: clientIpAddress(req), details: { amount: addition.toFixed(2), reference, previousBudget: budget.toFixed(2), totalFunding: total.toFixed(2) },
    } });
    return program;
  });
  const program = await recordFunding().catch(error => {
    if (["PROGRAM_CONCURRENT_CHANGE", "P2002"].includes(error.code)) return recordFunding();
    throw error;
  });
  res.json({ success: true, data: { program } });
});

export const updateProgramIntake = asyncHandler(async (req, res) => {
  const { programId } = req.validatedParams;
  const { action, applicationStartDate, applicationEndDate, reason } = req.validatedBody;
  const pause = action === "PAUSE";
  const reopen = action === "REOPEN";
  if (reopen && req.staffUser.role !== "SYSTEM_ADMIN") {
    throw new AppError(403, "PROGRAM_REOPEN_FORBIDDEN", "Only a System Administrator can reopen a cancelled program.");
  }
  const { program, previous } = await runProgramTransaction(async (tx) => {
    const existing = await getProgramOrThrow(programId, req.staffUser, tx);
    const allowedStatuses = reopen ? ["CANCELLED"] : pause ? ["ACTIVE"] : ["ACTIVE", "CLOSED"];
    if (!allowedStatuses.includes(existing.status)) {
      throw new AppError(409, "PROGRAM_INTAKE_UNAVAILABLE", "Check the program status and choose an available action.");
    }
    if (pause && existing.applicationsPaused) return { program: existing, previous: existing };
    const dates = {
      applicationStartDate: applicationStartDate === undefined ? existing.applicationStartDate : applicationStartDate,
      applicationEndDate: applicationEndDate === undefined ? existing.applicationEndDate : applicationEndDate,
    };
    if (!pause) {
      assertProgramDetailsValid({ ...existing, ...dates });
      if (dates.applicationEndDate && dates.applicationEndDate < enrollmentApplicationDate()) {
        throw new AppError(409, "PROGRAM_APPLICATION_CLOSED", "Set a new application end date before resuming intake.");
      }
      const remaining = new Decimal(existing.budgetAmount ?? 0).minus(await activeProgramAllocatedAmount(programId, tx));
      if (remaining.lte(0) || (existing.grantAmount != null && remaining.lt(existing.grantAmount))) {
        throw new AppError(409, "PROGRAM_FUNDING_INSUFFICIENT", "Record enough approved funding for a new allocation before resuming intake.");
      }
      if (reopen) {
        if (existing.grantAmount != null && new Decimal(existing.grantAmount).lte(0)) throw new AppError(409, "INVALID_PROGRAM_BUDGET", "The configured grant amount must be greater than zero.");
        if (!existing.criteria.length) throw new AppError(409, "PROGRAM_CRITERIA_REQUIRED", "An eligibility criterion is required to reopen this program.");
        await assertProgramCriteriaValid(existing.criteria, tx);
      }
      if (existing.status === "ACTIVE" && !existing.applicationsPaused
        && String(existing.applicationStartDate) === String(dates.applicationStartDate) && String(existing.applicationEndDate) === String(dates.applicationEndDate)) {
        return { program: existing, previous: existing };
      }
    }
    const program = await tx.program.update({ where: { programId },
      data: pause ? { applicationsPaused: true } : { ...dates, status: "ACTIVE", applicationsPaused: false }, select: programSelect });
    await tx.auditLog.create({ data: {
      userId: req.auth.userId, action: reopen ? "PROGRAM_REOPENED" : pause ? "PROGRAM_APPLICATIONS_PAUSED" : "PROGRAM_APPLICATIONS_RESUMED", entityAffected: "PROGRAM", recordId: programId,
      ipAddress: clientIpAddress(req), details: { previousStatus: existing.status, status: program.status,
        applicationStartDate: program.applicationStartDate?.toISOString() ?? null, applicationEndDate: program.applicationEndDate?.toISOString() ?? null,
        ...(reopen && { reason }) },
    } });
    return { program, previous: existing };
  });
  await publishProgramUpdateIfChanged(program, previous);
  res.json({ success: true, data: { program } });
});

async function changeProgramArchive(req, res, restoring) {
  const { programId } = req.validatedParams;
  const { reason } = req.validatedBody;
  const program = await runProgramTransaction(async (tx) => {
    const existing = await getProgramOrThrow(programId, req.staffUser, tx);
    if (restoring ? existing.status !== "ARCHIVED" : existing.status === "ARCHIVED") return existing;
    if (!restoring) {
      const [openDistribution, unresolvedClaim] = await Promise.all([
        tx.distribution.findFirst({ where: { programId, status: "OPEN" }, select: { distributionId: true } }),
        tx.claim.findFirst({ where: { distribution: { programId }, claimStatus: { in: ["PENDING", "VERIFIED"] } }, select: { claimId: true } }),
      ]);
      if (openDistribution || unresolvedClaim) {
        throw new AppError(409, "PROGRAM_HAS_ACTIVE_DISTRIBUTIONS", "Finish open distributions and resolve pending claims before archiving this program.");
      }
    }
    const archived = restoring ? await tx.program.findUniqueOrThrow({ where: { programId }, select: { archivedFrom: true } }) : null;
    const program = await tx.program.update({ where: { programId }, select: programSelect,
      data: restoring ? { status: archived.archivedFrom ?? "CLOSED", archivedFrom: null, archiveReason: null }
        : { status: "ARCHIVED", archivedFrom: existing.status, archiveReason: reason, applicationsPaused: existing.status === "ACTIVE" || existing.applicationsPaused },
    });
    await tx.auditLog.create({ data: {
      userId: req.auth.userId, action: restoring ? "PROGRAM_RESTORED" : "PROGRAM_ARCHIVED", entityAffected: "PROGRAM", recordId: programId,
      ipAddress: clientIpAddress(req), details: { reason, previousStatus: existing.status, status: program.status },
    } });
    return program;
  });
  res.json({ success: true, data: { program } });
}

export const archiveProgram = asyncHandler((req, res) => changeProgramArchive(req, res, false));
export const restoreProgram = asyncHandler((req, res) => changeProgramArchive(req, res, true));

export const getProgramEligibilityPreview = asyncHandler(async (req, res) => {
  const program = await getProgramOrThrow(req.validatedParams.programId, req.staffUser);
  if (program.criteria.length === 0) {
    throw new AppError(409, "PROGRAM_CRITERIA_REQUIRED", "Add an eligibility criterion to preview beneficiaries.");
  }
  const { page, pageSize, barangayId } = req.validatedQuery;
  const where = { status: "ACTIVE", ...(barangayId ? { barangayId } : {}) };
  const [beneficiaries, total] = await Promise.all([
    prisma.beneficiary.findMany({
      where,
      orderBy: [{ lastName: "asc" }, { firstName: "asc" }, { beneficiaryId: "asc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        beneficiaryId: true,
        firstName: true,
        lastName: true,
        birthDate: true,
        sex: true,
        barangayId: true,
        barangay: { select: { barangayName: true } },
        documents: {
          where: { reviewStatus: "ACCEPTED" },
          select: { documentType: true, documentName: true, reviewStatus: true },
        },
      },
    }),
    prisma.beneficiary.count({ where }),
  ]);
  const referenceDate = philippineDate();
  const enrollmentDate = new Date(`${referenceDate}T00:00:00Z`);
  const candidates = beneficiaries.map((beneficiary) => {
    let status;
    try {
      status = evaluateEnrollmentEligibility({ program, beneficiary, enrollmentDate }, { preview: true }).overallStatus;
      if (status === ELIGIBILITY_STATUSES.ELIGIBLE) {
        assertRequiredDocuments(program, beneficiary.documents, { acceptedOnly: true });
      }
    } catch (error) {
      if (!["REQUIRED_DOCUMENTS_NOT_ACCEPTED", "INVALID_ELIGIBILITY_DATA"].includes(error.code)) throw error;
      status = ELIGIBILITY_STATUSES.REVIEW_REQUIRED;
    }
    return {
      beneficiaryId: beneficiary.beneficiaryId,
      firstName: beneficiary.firstName,
      lastName: beneficiary.lastName,
      barangayName: beneficiary.barangay.barangayName,
      status,
    };
  });
  res.set("Cache-Control", "private, no-store");
  res.json({ success: true, data: {
    candidates, referenceDate, pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
  } });
});

export const updateProgram = asyncHandler(async (req, res) => {
  const { program, previous } = await runProgramTransaction(async (tx) => {
    const existingProgram = await getProgramOrThrow(
      req.validatedParams.programId,
      req.staffUser,
      tx,
    );
    assertProgramDraft(existingProgram);
    const data = programDocumentData(req.validatedBody, existingProgram);
    assertProgramDetailsValid({ ...existingProgram, ...data });

    const updatedProgram = await tx.program.update({
      where: { programId: existingProgram.programId },
      data,
      select: programSelect,
    });

    const changes = buildAuditChanges(existingProgram, updatedProgram, Object.keys(data), [
      "programName", "programCode", "programType", "grantAmount", "budgetAmount",
      "applicationStartDate", "applicationEndDate", "requiredDocumentTypes",
    ]);
    if (changes.length) await tx.auditLog.create({
      data: {
        userId: req.auth.userId,
        action: "PROGRAM_UPDATED",
        entityAffected: "PROGRAM",
        recordId: updatedProgram.programId,
        ipAddress: clientIpAddress(req),
        details: { changedFields: changes.map(({ field }) => field), changes },
      },
    });

    return { program: updatedProgram, previous: existingProgram };
  });

  await publishProgramUpdateIfChanged(program, previous);
  res.status(200).json({ success: true, data: { program } });
});

async function transitionProgram(req, res, nextStatus, action) {
  const program = await runProgramTransaction(async (tx) => {
    const existingProgram = await getProgramOrThrow(
      req.validatedParams.programId,
      req.staffUser,
      tx,
    );
    assertProgramTransition(existingProgram, nextStatus);

    if (nextStatus === "ACTIVE") {
      assertProgramDetailsValid(existingProgram);
      if (!(Number(existingProgram.budgetAmount) > 0) || (existingProgram.grantAmount != null && !(Number(existingProgram.grantAmount) > 0))) {
        throw new AppError(409, "INVALID_PROGRAM_BUDGET", "Enter a budget greater than zero and, if applicable, a grant greater than zero before activating the program.");
      }
      if (existingProgram.criteria.length === 0) {
        throw new AppError(
          409,
          "PROGRAM_CRITERIA_REQUIRED",
          "Add at least one eligibility criterion before activating the program.",
        );
      }
      await assertProgramCriteriaValid(existingProgram.criteria, tx);

      const today = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);
      if (existingProgram.applicationEndDate && existingProgram.applicationEndDate < today) {
        throw new AppError(
          409,
          "PROGRAM_APPLICATION_CLOSED",
          "A program with an expired application period cannot be activated.",
        );
      }
    }

    if (nextStatus === "CLOSED") {
      const pendingClaims = await tx.claim.count({
        where: {
          distribution: { programId: existingProgram.programId },
          claimStatus: { in: ["PENDING", "VERIFIED"] },
        },
      });
      if (pendingClaims > 0) {
        throw new AppError(409, "PROGRAM_HAS_UNRESOLVED_CLAIMS", "Resolve or cancel all pending and verified claims before closing this program.", { pendingClaims });
      }
    }

    const transition = await tx.program.updateMany({
      where: {
        programId: existingProgram.programId,
        status: existingProgram.status,
      },
      data: { status: nextStatus },
    });

    if (transition.count !== 1) {
      throw new AppError(
        409,
        "PROGRAM_STATUS_CHANGED",
        "Program status changed while this request was being processed. Refresh and try again.",
      );
    }

    const updatedProgram = await tx.program.findUniqueOrThrow({
      where: { programId: existingProgram.programId },
      select: programSelect,
    });

    await tx.auditLog.create({
      data: {
        userId: req.auth.userId,
        action,
        entityAffected: "PROGRAM",
        recordId: updatedProgram.programId,
        ipAddress: clientIpAddress(req),
        details: { previousStatus: existingProgram.status, status: nextStatus },
      },
    });

    return updatedProgram;
  });

  res.status(200).json({ success: true, data: { program } });
}

export const activateProgram = asyncHandler((req, res) => (
  transitionProgram(req, res, "ACTIVE", "PROGRAM_ACTIVATED")
));

export const closeProgram = asyncHandler((req, res) => (
  transitionProgram(req, res, "CLOSED", "PROGRAM_CLOSED")
));

export const cancelProgram = asyncHandler((req, res) => (
  transitionProgram(req, res, "CANCELLED", "PROGRAM_CANCELLED")
));

export const createCriterion = asyncHandler(async (req, res) => {
  const criterion = await runProgramTransaction(async (tx) => {
    const program = await getProgramOrThrow(
      req.validatedParams.programId,
      req.staffUser,
      tx,
    );
    assertProgramDraft(program);
    const [validatedCriterion] = await assertProgramCriteriaValid([req.validatedBody], tx);

    const createdCriterion = await tx.programCriterion.create({
      data: {
        programId: program.programId,
        ...validatedCriterion,
      },
      select: programCriterionSelect,
    });

    await tx.auditLog.create({
      data: {
        userId: req.auth.userId,
        action: "PROGRAM_CRITERION_CREATED",
        entityAffected: "PROGRAM_CRITERION",
        recordId: createdCriterion.criterionId,
        ipAddress: clientIpAddress(req),
        details: { programId: program.programId, fieldName: createdCriterion.fieldName },
      },
    });

    return createdCriterion;
  });

  res.status(201).json({ success: true, data: { criterion } });
});

async function getCriterionOrThrow(programId, criterionId, database = prisma) {
  const criterion = await database.programCriterion.findFirst({
    where: { programId, criterionId },
    select: programCriterionSelect,
  });

  if (!criterion) {
    throw new AppError(404, "PROGRAM_CRITERION_NOT_FOUND", "Program criterion was not found.");
  }

  return criterion;
}

export const updateCriterion = asyncHandler(async (req, res) => {
  const criterion = await runProgramTransaction(async (tx) => {
    const program = await getProgramOrThrow(
      req.validatedParams.programId,
      req.staffUser,
      tx,
    );
    assertProgramDraft(program);
    const existingCriterion = await getCriterionOrThrow(
      program.programId,
      req.validatedParams.criterionId,
      tx,
    );
    const [validatedCriterion] = await assertProgramCriteriaValid([{
      ...existingCriterion,
      ...req.validatedBody,
    }], tx);
    const updateData = Object.fromEntries(
      Object.keys(req.validatedBody).map((field) => [field, validatedCriterion[field]]),
    );

    const updatedCriterion = await tx.programCriterion.update({
      where: { criterionId: existingCriterion.criterionId },
      data: updateData,
      select: programCriterionSelect,
    });

    await tx.auditLog.create({
      data: {
        userId: req.auth.userId,
        action: "PROGRAM_CRITERION_UPDATED",
        entityAffected: "PROGRAM_CRITERION",
        recordId: updatedCriterion.criterionId,
        ipAddress: clientIpAddress(req),
        details: { programId: program.programId, changedFields: Object.keys(req.validatedBody) },
      },
    });

    return updatedCriterion;
  });

  res.status(200).json({ success: true, data: { criterion } });
});

export const deleteCriterion = asyncHandler(async (req, res) => {
  await runProgramTransaction(async (tx) => {
    const program = await getProgramOrThrow(
      req.validatedParams.programId,
      req.staffUser,
      tx,
    );
    assertProgramDraft(program);
    const existingCriterion = await getCriterionOrThrow(
      program.programId,
      req.validatedParams.criterionId,
      tx,
    );

    await tx.programCriterion.delete({ where: { criterionId: existingCriterion.criterionId } });
    await tx.auditLog.create({
      data: {
        userId: req.auth.userId,
        action: "PROGRAM_CRITERION_DELETED",
        entityAffected: "PROGRAM_CRITERION",
        recordId: existingCriterion.criterionId,
        ipAddress: clientIpAddress(req),
        details: { programId: program.programId },
      },
    });
  });

  res.status(204).send();
});
