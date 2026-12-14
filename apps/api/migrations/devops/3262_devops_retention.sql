ALTER TABLE devops_records ADD COLUMN retained_at timestamptz NOT NULL DEFAULT statement_timestamp();

CREATE TABLE devops_retention_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  version integer NOT NULL DEFAULT 1,
  days integer NOT NULL DEFAULT 730 CHECK (days BETWEEN 1 AND 3650)
);
INSERT INTO devops_retention_settings DEFAULT VALUES;
