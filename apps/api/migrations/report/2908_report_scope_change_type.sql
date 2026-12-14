-- Aggregate identical issue timelines before serializing history for the report.
CREATE TYPE report_scope_change AS (
  at timestamptz,
  field text,
  before jsonb,
  after jsonb
);
