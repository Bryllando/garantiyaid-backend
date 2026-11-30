-- Beneficiaries may sign in with a password instead of a texted code.
ALTER TABLE "beneficiary_mobile_accounts" ADD COLUMN "password_hash" VARCHAR(100);
ALTER TABLE "beneficiary_mobile_accounts" ADD COLUMN "failed_password_attempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "beneficiary_mobile_accounts" ADD COLUMN "password_locked_until" TIMESTAMPTZ(6);
