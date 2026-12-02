ALTER TABLE "distributions" ADD COLUMN "closed_at" TIMESTAMPTZ(6);

UPDATE "distributions" AS distribution
SET "closed_at" = closure."closed_at"
FROM (
  SELECT "record_id", MIN("created_at") AS "closed_at"
  FROM "audit_logs"
  WHERE "entity_affected" = 'DISTRIBUTION' AND "action" = 'DISTRIBUTION_CLOSED'
  GROUP BY "record_id"
) AS closure
WHERE distribution."distribution_id" = closure."record_id" AND distribution."status" = 'CLOSED';

CREATE INDEX "distributions_status_closed_at_idx" ON "distributions"("status", "closed_at");
