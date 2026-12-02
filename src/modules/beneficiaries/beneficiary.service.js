import prisma from "../../lib/prisma.js";
import { AppError } from "../../utils/AppError.js";
import { beneficiaryAccessScope, resolveBeneficiaryCreateBarangay } from "./beneficiary.policy.js";

export const beneficiarySelect = {
  beneficiaryId: true,
  firstName: true,
  middleName: true,
  lastName: true,
  birthDate: true,
  sex: true,
  address: true,
  sitioPurok: true,
  barangayId: true,
  contactNumber: true,
  email: true,
  philsysNumber: true,
  status: true,
  archiveReason: true,
  createdAt: true,
  updatedAt: true,
  mobileAccount: { select: { status: true, reviewedAt: true } },
  barangay: {
    select: {
      barangayId: true,
      barangayCode: true,
      barangayName: true,
      city: true,
      province: true,
      serviceAreas: true,
    },
  },
};

export async function getBeneficiaryOrThrow(beneficiaryId, staffUser, database = prisma) {
  const beneficiary = await database.beneficiary.findFirst({
    where: {
      beneficiaryId,
      ...beneficiaryAccessScope(staffUser),
    },
    select: beneficiarySelect,
  });

  if (!beneficiary) {
    throw new AppError(404, "BENEFICIARY_NOT_FOUND", "Beneficiary was not found.");
  }

  return beneficiary;
}

export async function ensureActiveBarangay(barangayId, database) {
  const barangay = await database.barangay.findUnique({
    where: { barangayId },
    select: { barangayId: true, isActive: true },
  });

  if (!barangay) {
    throw new AppError(404, "BARANGAY_NOT_FOUND", "Barangay was not found.");
  }

  if (!barangay.isActive) {
    throw new AppError(400, "BARANGAY_INACTIVE", "Beneficiaries cannot be assigned to an inactive barangay.");
  }
}

export async function createBeneficiaryRecord(database, input, staffUser, { ipAddress, source = "STAFF_WEB" }) {
  const barangayId = resolveBeneficiaryCreateBarangay(staffUser, input.barangayId);
  await ensureActiveBarangay(barangayId, database);
  await assertNoPotentialDuplicateBeneficiary({ ...input, barangayId }, database);
  const { beneficiaryId } = await database.beneficiary.create({
    data: { ...input, barangayId },
    select: { beneficiaryId: true },
  });

  await database.auditLog.create({
    data: {
      userId: staffUser.userId,
      action: "BENEFICIARY_CREATED",
      entityAffected: "BENEFICIARY",
      recordId: beneficiaryId,
      ipAddress,
      details: { source },
    },
  });
  return beneficiaryId;
}

export async function assertNoPotentialDuplicateBeneficiary({
  beneficiaryId,
  firstName,
  middleName,
  lastName,
  birthDate,
  barangayId,
}, database = prisma) {
  const duplicate = await database.beneficiary.findFirst({
    where: {
      ...(beneficiaryId ? { beneficiaryId: { not: beneficiaryId } } : {}),
      firstName: { equals: firstName, mode: "insensitive" },
      middleName: middleName
        ? { equals: middleName, mode: "insensitive" }
        : null,
      lastName: { equals: lastName, mode: "insensitive" },
      birthDate,
      barangayId,
    },
    select: { beneficiaryId: true },
  });

  if (duplicate) {
    throw new AppError(
      409,
      "POSSIBLE_DUPLICATE_BENEFICIARY",
      "A possible duplicate beneficiary record already exists.",
    );
  }
}
