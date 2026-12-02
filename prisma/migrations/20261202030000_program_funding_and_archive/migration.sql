ALTER TYPE "ProgramStatus" ADD VALUE 'ARCHIVED';
ALTER TABLE "programs"
  ADD COLUMN "applications_paused" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "archived_from" "ProgramStatus",
  ADD COLUMN "archive_reason" VARCHAR(500);
