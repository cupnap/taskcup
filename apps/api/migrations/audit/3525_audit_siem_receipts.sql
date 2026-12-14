CREATE TABLE audit_siem_receipts (
  sink text NOT NULL CHECK (sink IN ('file','syslog')),
  event_id uuid NOT NULL,
  delivered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(sink,event_id)
);
CREATE INDEX audit_siem_receipts_age ON audit_siem_receipts(delivered_at,sink,event_id);
