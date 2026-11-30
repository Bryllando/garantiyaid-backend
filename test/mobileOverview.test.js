import assert from "node:assert/strict";
import test from "node:test";
import { getMobileOverview } from "../src/modules/mobile/mobileOverview.service.js";

test("the mobile overview keeps the earliest appointment and finds the next QR appointment separately", async () => {
  const beneficiaryId = "beneficiary";
  const face = {
    scheduleId: "face-slot", distributionId: "face-event", queueNumber: 1, status: "SCHEDULED",
    slot: { slotStart: new Date("2030-05-01T01:00:00Z"), slotEnd: new Date("2030-05-01T02:00:00Z"), location: "Hall" },
    distribution: {
      title: "Face event", verificationRequirement: "BIOMETRIC",
      program: { programId: "program", programCode: "TEST", programName: "Test assistance", grantAmount: null },
    },
  };
  const qr = {
    ...face, scheduleId: "qr-slot", distributionId: "qr-event",
    slot: { ...face.slot, slotStart: new Date("2030-05-02T01:00:00Z"), slotEnd: new Date("2030-05-02T02:00:00Z") },
    distribution: { ...face.distribution, title: "QR event", verificationRequirement: "QR_OR_BIOMETRIC" },
  };
  const queries = [];
  const database = {
    enrollment: { findMany: async () => [] },
    schedule: {
      findFirst: async ({ where }) => {
        queries.push(where);
        return where.distribution.verificationRequirement ? qr : face;
      },
    },
  };
  const result = await getMobileOverview({ account: { beneficiaryId } }, database);
  assert.equal(result.nextSchedule.distributionId, face.distributionId);
  assert.equal(result.nextQrSchedule.distributionId, qr.distributionId);
  assert.equal(queries.length, 2);
  assert.deepEqual(queries[1], {
    ...queries[0],
    distribution: {
      ...queries[0].distribution,
      verificationRequirement: { in: ["QR", "QR_AND_BIOMETRIC", "QR_OR_BIOMETRIC"] },
    },
  });
  assert.equal(queries[1].beneficiaryId, beneficiaryId);
});
