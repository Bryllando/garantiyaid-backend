ALTER TABLE "chatbot_sessions"
  ADD COLUMN "mobile_account_id" UUID,
  ADD COLUMN "mobile_hidden_at" TIMESTAMPTZ(6),
  ADD CONSTRAINT "chatbot_sessions_mobile_account_id_fkey"
    FOREIGN KEY ("mobile_account_id") REFERENCES "beneficiary_mobile_accounts"("account_id")
    ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "chatbot_sessions_mobile_account_id_started_at_idx"
  ON "chatbot_sessions"("mobile_account_id", "started_at");
