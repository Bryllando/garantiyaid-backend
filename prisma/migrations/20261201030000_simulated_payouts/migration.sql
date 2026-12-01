ALTER TABLE "wallet_accounts"
  ADD COLUMN "reserved_payout_amount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  ADD CONSTRAINT "wallet_payout_reservation_valid"
    CHECK ("reserved_payout_amount" >= 0 AND "reserved_payout_amount" <= "balance");

CREATE TABLE "simulated_payouts" (
  "claim_id" UUID PRIMARY KEY REFERENCES "claims"("claim_id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "reference_no" VARCHAR(100) NOT NULL UNIQUE,
  "amount" DECIMAL(12,2) NOT NULL CHECK ("amount" > 0),
  "destination_last_four" CHAR(4) NOT NULL,
  "status" "TransactionStatus" NOT NULL DEFAULT 'PENDING',
  "requested_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completed_at" TIMESTAMPTZ(6),
  CONSTRAINT "simulated_payout_status_valid" CHECK (
    ("status" IN ('PENDING', 'FAILED') AND "completed_at" IS NULL)
    OR ("status" = 'COMPLETED' AND "completed_at" IS NOT NULL)
  )
);
CREATE INDEX "simulated_payouts_status_requested_at_idx" ON "simulated_payouts" ("status", "requested_at");
