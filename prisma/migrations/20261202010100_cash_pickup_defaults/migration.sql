ALTER TABLE "distributions" ALTER COLUMN "delivery_mode" SET DEFAULT 'PHYSICAL_CASH';

ALTER TABLE "simulated_payouts" DROP CONSTRAINT "simulated_payout_status_valid";
ALTER TABLE "simulated_payouts" ADD CONSTRAINT "simulated_payout_status_valid" CHECK (
  ("status" IN ('PENDING', 'FAILED', 'REVERSED') AND "completed_at" IS NULL)
  OR ("status" = 'COMPLETED' AND "completed_at" IS NOT NULL)
);

CREATE UNIQUE INDEX "transactions_cash_handover_claim_once" ON "transactions" ("claim_id")
  WHERE "transaction_type" = 'CASH_HANDOVER';
