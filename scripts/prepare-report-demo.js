import assert from "node:assert/strict";
import { env } from "../src/config/env.js";
import prisma from "../src/lib/prisma.js";
import { philippineDate } from "../src/lib/philippine-date.js";
import { buildDistributionSlotRows } from "../src/modules/distributions/distributionSlot.service.js";

const aidCode = "DEMO-REPORT-AID";
const educationCode = "DEMO-REPORT-EDU";
const marker = "DEMO ONLY - Synthetic records for testing GarantiyAid reports.";
const eventTitle = "DEMO ONLY - Assistance distribution";
const participants = [
  { firstName: "Maria", lastName: "Dela Cruz", programCode: aidCode, status: "APPROVED", schedule: "CHECKED_IN" },
  { firstName: "José", lastName: "Peña", programCode: aidCode, status: "APPROVED", schedule: "MISSED" },
  { firstName: "Ana", lastName: "Villanueva", programCode: aidCode, status: "APPROVED" },
  { firstName: "Liza", lastName: "Reyes", programCode: aidCode, status: "PENDING" },
  { firstName: "Rico", lastName: "Santos", programCode: educationCode, status: "APPROVED" },
];

try {
  assert.ok(process.argv.includes("--local-demo"), "Pass --local-demo to prepare sample records.");
  assert.notEqual(env.nodeEnv, "production", "Report demo refuses production.");
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(env.databaseUrl).hostname), "Report demo requires local PostgreSQL.");

  const result = await prisma.$transaction(async (tx) => {
    const existing = await tx.program.findMany({ where: { programCode: { in: [aidCode, educationCode] } } });
    if (existing.length) {
      assert.ok(existing.length === 2 && existing.every(program => program.description === marker), "Reserved demo codes are already in use.");
      const aidProgram = existing.find(program => program.programCode === aidCode);
      const event = await tx.distribution.findFirstOrThrow({ where: { programId: aidProgram.programId, title: eventTitle } });
      const education = existing.find(program => program.programCode === educationCode);
      return { aidProgramId: aidProgram.programId, educationProgramId: education.programId, distributionId: event.distributionId, reused: true };
    }

    const admin = await tx.user.findFirst({ where: { role: "SYSTEM_ADMIN", isActive: true }, orderBy: { createdAt: "asc" } });
    const reviewer = await tx.user.findFirst({ where: { role: "DSWD_STAFF", isActive: true }, orderBy: { createdAt: "asc" } });
    assert.ok(admin && reviewer, "The report demo needs an active System Admin and a DSWD Staff reviewer.");
    const { barangayId } = await tx.barangay.create({
      data: { barangayCode: "DEMO-REPORT", barangayName: "Barangay Halimbawa", city: "Demo City", province: "Demo Province" },
    });
    const program = (programCode, programName, status, grantAmount, budgetAmount) => tx.program.create({
      data: { programCode, programName, programType: "CASH_ASSISTANCE", status, grantAmount, budgetAmount, description: marker, createdById: admin.userId },
    });
    const aid = await program(aidCode, "DEMO ONLY - Community Assistance", "ACTIVE", "500", "1500");
    const education = await program(educationCode, "DEMO ONLY - Education Assistance", "CLOSED", "500", "500");
    const yesterday = new Date(Date.now() - 86_400_000);
    const distributionDate = new Date(`${philippineDate(yesterday)}T00:00:00Z`);
    const enrollmentDate = new Date(+distributionDate - 7 * 86_400_000);
    const event = await tx.distribution.create({
      data: {
        title: eventTitle, programId: aid.programId, createdById: admin.userId, barangayId, distributionDate,
        startTime: new Date("1970-01-01T09:00:00Z"), endTime: new Date("1970-01-01T10:00:00Z"),
        slotDurationMinutes: 60, status: "OPEN", deliveryMode: "SIMULATED_WALLET", location: "DEMO ONLY - Sample hall",
      },
    });
    const { distributionId } = event;
    const [slotData] = buildDistributionSlotRows(event, 2);
    const slot = await tx.distributionSlot.create({ data: slotData });
    let queueNumber = 0;
    for (const [index, participant] of participants.entries()) {
      const { firstName, lastName, programCode, status, schedule } = participant;
      const { beneficiaryId } = await tx.beneficiary.create({
        data: { barangayId, firstName, middleName: "Demo", lastName, birthDate: new Date(Date.UTC(1990 + index, 0, 15)), sex: "UNKNOWN", address: marker },
      });
      const { enrollmentId } = await tx.enrollment.create({
        data: {
          beneficiaryId, programId: programCode === aidCode ? aid.programId : education.programId,
          enrollmentDate, status, submittedById: admin.userId, createdAt: enrollmentDate,
          ...(status === "APPROVED" && { reviewedById: reviewer.userId, reviewedAt: distributionDate, reviewNotes: marker }),
        },
      });
      if (!schedule) continue;
      queueNumber += 1;
      const { allocationId } = await tx.distributionAllocation.create({
        data: { beneficiaryId, distributionId, enrollmentId, amount: "500", allocationStatus: "ALLOCATED", allocatedById: admin.userId, allocatedAt: slot.slotStart },
      });
      const { scheduleId } = await tx.schedule.create({
        data: { beneficiaryId, distributionId, slotId: slot.slotId, queueNumber, status: schedule, createdAt: slot.slotStart },
      });
      if (schedule === "CHECKED_IN") {
        await tx.claim.create({
          data: { beneficiaryId, distributionId, allocationId, scheduleId, claimStatus: "VERIFIED", qrVerified: true, verifiedById: reviewer.userId, verifiedAt: slot.slotStart, createdAt: slot.slotStart },
        });
      }
    }
    return { aidProgramId: aid.programId, educationProgramId: education.programId, distributionId, reused: false };
  }, { isolationLevel: "Serializable" });
  console.log(JSON.stringify(result));
} finally {
  await prisma.$disconnect();
}
