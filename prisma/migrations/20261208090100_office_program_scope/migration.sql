CREATE TABLE "offices" (
  "office_id" UUID NOT NULL,
  "office_code" VARCHAR(30) NOT NULL,
  "office_name" VARCHAR(150) NOT NULL,
  CONSTRAINT "offices_pkey" PRIMARY KEY ("office_id")
);
CREATE UNIQUE INDEX "offices_office_code_key" ON "offices"("office_code");
CREATE SEQUENCE "office_staff_id_seq" AS BIGINT START WITH 1;

ALTER TABLE "users" ADD COLUMN "office_id" UUID REFERENCES "offices"("office_id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "users_office_id_idx" ON "users"("office_id");
ALTER TABLE "users" DROP CONSTRAINT "users_role_username_check";
ALTER TABLE "users" ADD CONSTRAINT "users_role_username_check" CHECK (
  ("role" IN ('DSWD_STAFF', 'PROGRAM_OFFICER', 'PROGRAM_APPROVER') AND "username" IS NULL)
  OR ("role" IN ('SYSTEM_ADMIN', 'BARANGAY_FACILITATOR') AND "username" IS NOT NULL AND "username" = LOWER("username")
    AND "username" ~ '^[a-z][a-z0-9._]{3,29}$')
);
ALTER TABLE "users" ADD CONSTRAINT "users_office_role_check" CHECK (
  ("role" IN ('PROGRAM_OFFICER', 'PROGRAM_APPROVER') AND "office_id" IS NOT NULL AND "barangay_id" IS NULL)
  OR ("role" NOT IN ('PROGRAM_OFFICER', 'PROGRAM_APPROVER') AND "office_id" IS NULL)
);

ALTER TABLE "programs" ADD COLUMN "office_id" UUID REFERENCES "offices"("office_id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "programs_office_id_idx" ON "programs"("office_id");

CREATE TABLE "enrollment_document_reviews" (
  "enrollment_id" UUID NOT NULL REFERENCES "enrollments"("enrollment_id") ON DELETE CASCADE ON UPDATE CASCADE,
  "document_id" UUID NOT NULL REFERENCES "beneficiary_documents"("document_id") ON DELETE CASCADE ON UPDATE CASCADE,
  "review_status" "DocumentReviewStatus" NOT NULL CHECK ("review_status" IN ('ACCEPTED', 'REJECTED')),
  "review_notes" TEXT,
  CONSTRAINT "enrollment_document_reviews_pkey" PRIMARY KEY ("enrollment_id", "document_id")
);
CREATE INDEX "enrollment_document_reviews_document_id_idx" ON "enrollment_document_reviews"("document_id");

ALTER TABLE "audit_logs" ADD COLUMN "program_id" UUID REFERENCES "programs"("program_id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "audit_logs_program_id_created_at_idx" ON "audit_logs"("program_id", "created_at");

CREATE FUNCTION office_audit_program(entity TEXT, record UUID, detail JSONB) RETURNS UUID
LANGUAGE sql STABLE AS $$
  SELECT CASE entity
    WHEN 'PROGRAM' THEN (SELECT program_id FROM programs WHERE program_id = record)
    WHEN 'PROGRAM_CRITERION' THEN (SELECT program_id FROM program_criteria WHERE criterion_id = record)
    WHEN 'ENROLLMENT' THEN (SELECT program_id FROM enrollments WHERE enrollment_id = record)
    WHEN 'DISTRIBUTION' THEN (SELECT program_id FROM distributions WHERE distribution_id = record)
    WHEN 'DISTRIBUTION_ALLOCATION' THEN (SELECT d.program_id FROM distribution_allocations a JOIN distributions d USING (distribution_id) WHERE a.allocation_id = record)
    WHEN 'DISTRIBUTION_SLOT' THEN (SELECT d.program_id FROM distribution_slots s JOIN distributions d USING (distribution_id) WHERE s.slot_id = record)
    WHEN 'SCHEDULE' THEN (SELECT d.program_id FROM schedules s JOIN distributions d USING (distribution_id) WHERE s.schedule_id = record)
    WHEN 'CLAIM' THEN (SELECT d.program_id FROM claims c JOIN distributions d USING (distribution_id) WHERE c.claim_id = record)
    WHEN 'CLAIM_RECEIPT' THEN (SELECT d.program_id FROM claim_receipts r JOIN claims c USING (claim_id) JOIN distributions d ON d.distribution_id = c.distribution_id WHERE r.receipt_id = record)
    WHEN 'CLAIM_DISPUTE' THEN (SELECT d.program_id FROM claim_disputes r JOIN claims c USING (claim_id) JOIN distributions d ON d.distribution_id = c.distribution_id WHERE r.dispute_id = record)
    WHEN 'TRANSACTION' THEN (SELECT d.program_id FROM transactions t JOIN distributions d USING (distribution_id) WHERE t.transaction_id = record)
    WHEN 'REPORT' THEN COALESCE(
      (SELECT p.program_id FROM programs p WHERE p.program_id::text = detail->>'programId'),
      (SELECT d.program_id FROM distributions d WHERE d.distribution_id::text = detail->>'distributionId')
    )
    WHEN 'AUDIT_FLAG' THEN (SELECT d.program_id FROM distributions d WHERE d.distribution_id::text = detail->>'distributionId')
    ELSE NULL
  END
$$;

CREATE FUNCTION assign_audit_program() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.program_id IS NULL THEN
    NEW.program_id := office_audit_program(NEW.entity_affected, NEW.record_id, NEW.details);
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER audit_log_program_scope BEFORE INSERT ON "audit_logs"
  FOR EACH ROW EXECUTE FUNCTION assign_audit_program();

UPDATE "audit_logs"
SET "program_id" = office_audit_program("entity_affected", "record_id", "details")
WHERE "entity_affected" IN (
  'PROGRAM', 'PROGRAM_CRITERION', 'ENROLLMENT', 'DISTRIBUTION', 'DISTRIBUTION_ALLOCATION',
  'DISTRIBUTION_SLOT', 'SCHEDULE', 'CLAIM', 'CLAIM_RECEIPT', 'CLAIM_DISPUTE', 'TRANSACTION', 'REPORT', 'AUDIT_FLAG'
);
