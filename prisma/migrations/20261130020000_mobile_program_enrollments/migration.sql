ALTER TABLE "enrollments"
    ALTER COLUMN "submitted_by" DROP NOT NULL,
    ADD COLUMN "submitted_from_mobile" BOOLEAN NOT NULL DEFAULT false,
    ADD CONSTRAINT "enrollments_submitter_source_check" CHECK ("submitted_by" IS NOT NULL OR "submitted_from_mobile");
