import test from "node:test";
import assert from "node:assert/strict";
import { maskName, mobileTransferEntry, walletNumberFor } from "../src/modules/mobile/mobileWalletActions.service.js";
import { mobileWalletTransferSchema } from "../src/modules/mobile/mobile.schemas.js";

test("wallet numbers come from the wallet id and names are masked for recipients", () => {
  assert.equal(walletNumberFor("1a2b3c4d-0000-4000-8000-000000000000"), "GA-1A2B3C4D");
  assert.equal(maskName("Ana", "Wallet"), "A** W*****");
  assert.equal(maskName("Jo", ""), "J*");
});

test("transfer requests accept pesos with centavos up to the limit and an own request id", () => {
  const valid = { recipientWalletNumber: "ga-1a2b3c4d", amount: 250.5, requestId: "6b1f3f3e-9d0a-4f0e-8a4c-0b9e2f1d3c5a" };
  assert.equal(mobileWalletTransferSchema.parse(valid).recipientWalletNumber, "GA-1A2B3C4D");
  for (const amount of [0.5, 5000.01, 1.005]) assert.equal(mobileWalletTransferSchema.safeParse({ ...valid, amount }).success, false);
  assert.equal(mobileWalletTransferSchema.safeParse({ ...valid, recipientWalletNumber: "GA-123" }).success, false);
  assert.equal(mobileWalletTransferSchema.safeParse({ ...valid, beneficiaryId: valid.requestId }).success, false, "Only the listed fields");
});

test("a sent transfer reads as negative in the app history and a received one as positive", () => {
  const base = { transactionId: "t", amount: "250.50", referenceNo: "GYA-SIM-XFER-OUT-1", status: "COMPLETED", createdAt: new Date("2026-12-01T00:00:00Z"), description: null };
  assert.equal(mobileTransferEntry({ ...base, transactionType: "SIMULATED_TRANSFER_OUT" }, "GA-1").amount, -250.5);
  assert.equal(mobileTransferEntry({ ...base, transactionType: "SIMULATED_TRANSFER_IN" }, "GA-2").amount, 250.5);
});
