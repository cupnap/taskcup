ALTER TABLE automation_usage ADD COLUMN overage_steps bigint NOT NULL DEFAULT 0 CHECK(overage_steps>=0);
