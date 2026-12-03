ALTER TABLE "mobile_intakes"
    DROP CONSTRAINT "mobile_intakes_kind_check",
    DROP CONSTRAINT "mobile_intakes_status_check",
    ADD CONSTRAINT "mobile_intakes_kind_check" CHECK ("kind" IN ('REGISTRATION', 'BURIAL', 'PROFILE_CHANGE')),
    ADD CONSTRAINT "mobile_intakes_status_check" CHECK (
        "status" IN ('SUBMITTED', 'CORRECTION', 'COMPLETED')
        OR ("kind" = 'PROFILE_CHANGE' AND "status" = 'REJECTED')
    );
