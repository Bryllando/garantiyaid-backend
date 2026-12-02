-- A beneficiary may enroll their own face from the mobile app; staff enrollment keeps recording the staff member.
ALTER TABLE "biometric_data"
  ALTER COLUMN "enrolled_by" DROP NOT NULL,
  ADD COLUMN "self_enrolled" BOOLEAN NOT NULL DEFAULT false;
