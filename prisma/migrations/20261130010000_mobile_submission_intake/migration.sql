CREATE TABLE "mobile_intakes" (
    "intake_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "kind" VARCHAR(20) NOT NULL CHECK ("kind" IN ('REGISTRATION', 'BURIAL')),
    "status" VARCHAR(20) NOT NULL DEFAULT 'SUBMITTED' CHECK ("status" IN ('SUBMITTED', 'CORRECTION', 'COMPLETED')),
    "revision" INTEGER NOT NULL DEFAULT 1,
    "details" JSONB NOT NULL,
    "files" JSONB NOT NULL,
    "fingerprint" VARCHAR(64) NOT NULL,
    "face_check" JSONB,
    "selfie" TEXT,
    "selfie_expires_at" TIMESTAMPTZ(6),
    "correction" JSONB,
    "referral_id" UUID,
    "submitted_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "mobile_intakes_pkey" PRIMARY KEY ("intake_id"),
    CONSTRAINT "mobile_intakes_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "mobile_beneficiary_accounts"("account_id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "mobile_intakes_account_id_kind_idx" ON "mobile_intakes"("account_id", "kind");
CREATE INDEX "mobile_intakes_kind_status_submitted_at_idx" ON "mobile_intakes"("kind", "status", "submitted_at");
CREATE INDEX "mobile_intakes_selfie_expires_at_idx" ON "mobile_intakes"("selfie_expires_at");
