import prisma from "../../lib/prisma.js";
import { AppError } from "../../utils/AppError.js";
import { distributionAccessWhere } from "./distribution.policy.js";
import {
  distributionSessionWindows,
  formatPhilippineInstant,
  philippineInstant,
} from "./distributionSlot.service.js";

const DISTRIBUTION_TIME_RESERVING_STATUSES = Object.freeze(["DRAFT", "OPEN"]);

export const distributionSelect = {
  distributionId: true,
  programId: true,
  createdById: true,
  title: true,
  distributionDate: true,
  startTime: true,
  endTime: true,
  slotDurationMinutes: true,
  location: true,
  barangayId: true,
  status: true,
  deliveryMode: true,
  packageName: true,
  packageUnit: true,
  packageQuantity: true,
  verificationRequirement: true,
  manualVerificationBasis: true,
  closedAt: true,
  createdAt: true,
  updatedAt: true,
  program: {
    select: {
      programId: true,
      programName: true,
      programCode: true,
      programType: true,
      officeId: true,
      status: true,
    },
  },
  barangay: {
    select: {
      barangayId: true,
      barangayCode: true,
      barangayName: true,
      city: true,
      province: true,
      serviceAreas: true,
      isActive: true,
    },
  },
  createdBy: {
    select: {
      userId: true,
      employeeId: true,
      username: true,
      fullName: true,
      role: true,
    },
  },
};

function timeMinutes(value) {
  return value.getUTCHours() * 60 + value.getUTCMinutes();
}

function currentPhilippineDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Manila",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return new Date(`${values.year}-${values.month}-${values.day}T00:00:00.000Z`);
}

export function distributionToResponse(distribution) {
  return {
    ...distribution,
    distributionDate: distribution.distributionDate.toISOString().slice(0, 10),
    startTime: distribution.startTime.toISOString().slice(11, 16),
    endTime: distribution.endTime.toISOString().slice(11, 16),
  };
}

export function assertDistributionConfigurationValid(distribution, now = new Date()) {
  if ((distribution.verificationRequirement === "MANUAL" && !distribution.manualVerificationBasis)
      || (distribution.manualVerificationBasis && ["QR_AND_BIOMETRIC", "BIOMETRIC_AND_SIGNATURE"].includes(distribution.verificationRequirement))) {
    throw new AppError(400, "INVALID_MANUAL_VERIFICATION_CONFIGURATION", "Manual verification needs an office-approved basis and cannot replace an event's required combined checks.");
  }
  const packageFields = [distribution.packageName, distribution.packageUnit, distribution.packageQuantity];
  if (packageFields.some((value) => value != null)
      && (distribution.deliveryMode !== "PHYSICAL_GOODS" || packageFields.some((value) => value == null))) {
    throw new AppError(400, "INVALID_PHYSICAL_PACKAGE", "Provide the package name, unit and quantity together for physical assistance only.");
  }
  if (distribution.distributionDate < currentPhilippineDate(now)) {
    throw new AppError(
      400,
      "DISTRIBUTION_DATE_IN_PAST",
      "Distribution date cannot be earlier than today.",
    );
  }

  const startMinutes = timeMinutes(distribution.startTime);
  const endMinutes = timeMinutes(distribution.endTime);
  if (startMinutes >= endMinutes) {
    throw new AppError(
      400,
      "INVALID_DISTRIBUTION_TIME_RANGE",
      "Distribution end time must be later than the start time.",
    );
  }

  if (distribution.slotDurationMinutes > endMinutes - startMinutes) {
    throw new AppError(
      400,
      "INVALID_SLOT_DURATION",
      "Slot duration must fit within the distribution event time range.",
    );
  }

  if ((endMinutes - startMinutes) % distribution.slotDurationMinutes !== 0) {
    throw new AppError(
      400,
      "DISTRIBUTION_SLOT_INTERVAL_UNEVEN",
      "Distribution time range must divide evenly by the configured slot duration.",
    );
  }
}

export function assertDistributionWindowNotEnded(distribution, now = new Date()) {
  const endsAt = philippineInstant(distribution.distributionDate, timeMinutes(distribution.endTime));
  if (endsAt <= now) {
    throw new AppError(400, "DISTRIBUTION_WINDOW_ENDED", "This service time has already ended in Philippine time. Choose a future date or a later service time before saving the event.");
  }
}

export function assertDistributionDraft(distribution) {
  if (distribution.status !== "DRAFT") {
    throw new AppError(
      409,
      "DISTRIBUTION_NOT_EDITABLE",
      "Only draft distribution events can be edited.",
    );
  }
}

export function assertPhysicalPackageReady(distribution) {
  if (distribution.deliveryMode === "PHYSICAL_GOODS" && !distribution.packageQuantity) {
    throw new AppError(409, "PHYSICAL_PACKAGE_REQUIRED", "Edit the draft and define the assistance package, unit and quantity per beneficiary before opening.");
  }
}

export function assertDistributionTransition(distribution, nextStatus) {
  const allowedTransitions = {
    DRAFT: ["OPEN", "CANCELLED"],
    OPEN: ["CLOSED"],
    CLOSED: [],
    CANCELLED: [],
  };

  if (!allowedTransitions[distribution.status]?.includes(nextStatus)) {
    throw new AppError(
      409,
      "INVALID_DISTRIBUTION_TRANSITION",
      `Distribution event cannot transition from ${distribution.status} to ${nextStatus}.`,
    );
  }
}

export async function assertActiveDistributionProgram(programId, database = prisma) {
  const program = await database.program.findUnique({
    where: { programId },
    select: { programId: true, status: true },
  });

  if (!program) {
    throw new AppError(404, "PROGRAM_NOT_FOUND", "Assistance program was not found.");
  }

  if (program.status !== "ACTIVE") {
    throw new AppError(
      409,
      "PROGRAM_NOT_ACTIVE",
      "Distribution events can only be created for active assistance programs.",
    );
  }
}

export async function assertActiveDistributionBarangay(barangayId, database = prisma) {
  const barangay = await database.barangay.findUnique({
    where: { barangayId },
    select: { barangayId: true, isActive: true },
  });

  if (!barangay) {
    throw new AppError(404, "BARANGAY_NOT_FOUND", "Barangay was not found.");
  }

  if (!barangay.isActive) {
    throw new AppError(
      409,
      "BARANGAY_INACTIVE",
      "Distribution events can only be assigned to active barangays.",
    );
  }
}

function summaryOverlapWhere({ startsAt, endsAt }) {
  const localStart = formatPhilippineInstant(startsAt);
  const localEnd = formatPhilippineInstant(endsAt);
  return {
    distributionDate: new Date(`${localStart.slice(0, 10)}T00:00:00Z`),
    startTime: { lt: new Date(`1970-01-01T${localEnd.slice(11, 19)}Z`) },
    endTime: { gt: new Date(`1970-01-01T${localStart.slice(11, 19)}Z`) },
  };
}

export async function assertNoDistributionScheduleOverlap(
  { distributionId, barangayId },
  windows,
  database,
  code = "DISTRIBUTION_TIME_CONFLICT",
) {
  const slotOverlap = {
    OR: windows.map(({ startsAt, endsAt }) => ({
      slotStart: { lt: endsAt },
      slotEnd: { gt: startsAt },
    })),
  };
  const conflict = await database.distribution.findFirst({
    where: {
      ...(distributionId ? { distributionId: { not: distributionId } } : {}),
      barangayId,
      status: { in: DISTRIBUTION_TIME_RESERVING_STATUSES },
      OR: [
        { slots: { some: slotOverlap } },
        { slots: { none: {} }, OR: windows.map(summaryOverlapWhere) },
      ],
    },
    orderBy: [{ distributionDate: "asc" }, { startTime: "asc" }, { distributionId: "asc" }],
    select: {
      distributionId: true,
      title: true,
      status: true,
      distributionDate: true,
      startTime: true,
      endTime: true,
      slots: {
        where: slotOverlap,
        orderBy: { slotStart: "asc" },
        take: 1,
        select: { slotStart: true, slotEnd: true },
      },
    },
  });

  if (!conflict) return;

  let { distributionDate, startTime, endTime } = distributionToResponse(conflict);
  const [slot] = conflict.slots;
  if (slot) {
    const start = formatPhilippineInstant(slot.slotStart);
    distributionDate = start.slice(0, 10);
    startTime = start.slice(11, 16);
    endTime = formatPhilippineInstant(slot.slotEnd).slice(11, 16);
  }

  throw new AppError(
    409,
    code,
    `"${conflict.title}" (${conflict.status.toLowerCase()}) overlaps this barangay on ${distributionDate}, ${startTime}–${endTime} Philippine time.`,
    { conflictingDistributionId: conflict.distributionId },
  );
}

export async function assertNoDistributionOverlap(distribution, database = prisma) {
  const { distributionId, distributionDate, startTime, endTime } = distribution;
  const slots = distributionId ? await database.distributionSlot.findMany({
    where: { distributionId },
    select: { sessionId: true, slotStart: true, slotEnd: true },
  }) : [];
  const windows = slots.length ? distributionSessionWindows(slots) : [{
    startsAt: philippineInstant(distributionDate, timeMinutes(startTime)),
    endsAt: philippineInstant(distributionDate, timeMinutes(endTime)),
  }];
  await assertNoDistributionScheduleOverlap(distribution, windows, database);
}

export async function getDistributionOrThrow(distributionId, staffUser, database = prisma) {
  const distribution = await database.distribution.findFirst({
    where: {
      distributionId,
      ...distributionAccessWhere(staffUser),
    },
    select: distributionSelect,
  });

  if (!distribution) {
    throw new AppError(404, "DISTRIBUTION_NOT_FOUND", "Distribution event was not found.");
  }

  return distribution;
}
