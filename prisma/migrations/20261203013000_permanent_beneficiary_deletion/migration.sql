CREATE TABLE "pending_beneficiary_file_deletions" (
    "file_path" VARCHAR(255) NOT NULL,
    "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "pending_beneficiary_file_deletions_pkey" PRIMARY KEY ("file_path")
);

CREATE INDEX "pending_beneficiary_file_deletions_next_attempt_at_idx"
ON "pending_beneficiary_file_deletions" ("next_attempt_at");
