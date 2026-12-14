CREATE TABLE site_export_sandbox (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
