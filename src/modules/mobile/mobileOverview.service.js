import prisma from "../../lib/prisma.js";
import { QR_VERIFICATION_REQUIREMENTS } from "../distributions/distributionClaim.service.js";
import { distributionSlotToResponse } from "../distributions/distributionSlot.service.js";

export const mobileProgramSummarySelect = {
  programId: true, programCode: true, programName: true,
  office: { select: { officeName: true } },
};

export function mobileProgramSummary(program) {
  return {
    id: program.programId, code: program.programCode, name: program.programName,
    officeName: program.office?.officeName ?? null,
  };
}

const programSelect = {
  ...mobileProgramSummarySelect, programType: true,
  description: true, grantAmount: true,
};

function mobileProgram(program) {
  return {
    ...mobileProgramSummary(program),
    type: program.programType, description: program.description,
    grantAmount: program.grantAmount === null ? null : Number(program.grantAmount),
  };
}

function findUpcomingSchedule(database, beneficiaryId, now, qrOnly = false, distributionId) {
  return database.schedule.findFirst({
    where: {
      beneficiaryId, ...(distributionId && { distributionId }), status: { in: ["SCHEDULED", "CHECKED_IN"] },
      slot: { slotEnd: { gt: now }, slotStatus: { not: "CLOSED" } },
      distribution: {
        status: "OPEN", program: { status: "ACTIVE" },
        allocations: { some: {
          beneficiaryId, allocationStatus: "ALLOCATED", enrollment: { status: "APPROVED" },
        } },
        ...(qrOnly && { verificationRequirement: { in: QR_VERIFICATION_REQUIREMENTS } }),
      },
    },
    select: {
      scheduleId: true, distributionId: true, queueNumber: true, status: true,
      slot: { select: { slotStart: true, slotEnd: true, location: true } },
      distribution: { select: { title: true, verificationRequirement: true, program: { select: programSelect } } },
    },
    orderBy: [{ slot: { slotStart: "asc" } }, { scheduleId: "asc" }],
  });
}

export async function getMobileScheduleForDistribution(beneficiaryId, distributionId, database) {
  return mobileSchedule(await findUpcomingSchedule(database, beneficiaryId, new Date(), false, distributionId));
}

function mobileSchedule(schedule) {
  if (!schedule) return null;
  const slot = distributionSlotToResponse(schedule.slot);
  return {
    id: schedule.scheduleId, distributionId: schedule.distributionId,
    title: schedule.distribution.title, date: slot.slotStart.slice(0, 10),
    slotStart: slot.slotStart, slotEnd: slot.slotEnd,
    queueNumber: schedule.queueNumber, status: schedule.status.toLowerCase(),
    location: schedule.slot.location, program: mobileProgram(schedule.distribution.program),
    verificationRequirement: schedule.distribution.verificationRequirement,
  };
}

export async function getMobileOverview(session, database = prisma) {
  const beneficiaryId = session.account.beneficiaryId;
  const now = new Date();
  const [enrollments, schedule] = await Promise.all([
    database.enrollment.findMany({
      where: { beneficiaryId },
      select: {
        enrollmentId: true, enrollmentDate: true, status: true,
        reviewNotes: true, reviewedAt: true, program: { select: programSelect },
      },
      orderBy: [{ enrollmentDate: "desc" }, { enrollmentId: "asc" }],
    }),
    findUpcomingSchedule(database, beneficiaryId, now),
  ]);
  const nextSchedule = mobileSchedule(schedule);
  let nextQrSchedule = nextSchedule;
  if (nextSchedule && !QR_VERIFICATION_REQUIREMENTS.includes(nextSchedule.verificationRequirement)) {
    nextQrSchedule = mobileSchedule(await findUpcomingSchedule(database, beneficiaryId, now, true));
  }
  return {
    enrollments: enrollments.map(enrollment => ({
      id: enrollment.enrollmentId,
      enrollmentDate: enrollment.enrollmentDate.toISOString().slice(0, 10),
      status: enrollment.status.toLowerCase(),
      reviewNotes: enrollment.reviewNotes,
      reviewedAt: enrollment.reviewedAt?.toISOString() ?? null,
      program: mobileProgram(enrollment.program),
    })),
    nextSchedule,
    nextQrSchedule,
  };
}
