CREATE TABLE security_detect_alert_activity (
  alert_id uuid NOT NULL REFERENCES security_detect_alerts(id) ON DELETE CASCADE,
  signal_id uuid NOT NULL,
  at timestamptz NOT NULL,
  weight integer NOT NULL CHECK (weight>0),
  PRIMARY KEY (alert_id,signal_id)
);
CREATE INDEX security_detect_activity_order ON security_detect_alert_activity(alert_id,at,signal_id);
