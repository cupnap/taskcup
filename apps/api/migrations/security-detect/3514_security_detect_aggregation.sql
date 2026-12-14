ALTER TABLE security_detect_alerts
  DROP CONSTRAINT security_detect_alerts_kind_check,
  ADD CONSTRAINT security_detect_alerts_kind_check CHECK (
    kind IN ('massExport','massDelete','suspiciousLogin','permissionChange','dlp','controlsWeakened')) NOT VALID,
  DROP CONSTRAINT security_detect_alerts_severity_check,
  ADD CONSTRAINT security_detect_alerts_severity_check CHECK (severity IN ('low','medium','high','critical')) NOT VALID,
  ADD COLUMN target_id uuid;
ALTER TABLE security_detect_signals
  DROP CONSTRAINT security_detect_signals_kind_check,
  ADD CONSTRAINT security_detect_signals_kind_check CHECK (
    kind IN ('massExport','massDelete','suspiciousLogin','permissionChange','dlp','controlsWeakened')) NOT VALID,
  ADD COLUMN origin text;
ALTER TABLE security_detect_settings
  ADD COLUMN mail_hourly_limit integer NOT NULL DEFAULT 20 CHECK (mail_hourly_limit BETWEEN 1 AND 1000);

CREATE TABLE security_detect_dlp_findings (
  id uuid PRIMARY KEY,
  alert_id uuid NOT NULL REFERENCES security_detect_alerts(id) ON DELETE CASCADE,
  at timestamptz NOT NULL,
  labels text[] NOT NULL
);
CREATE INDEX security_detect_dlp_finding_alert ON security_detect_dlp_findings(alert_id);
CREATE INDEX security_detect_dlp_finding_retention ON security_detect_dlp_findings(at,id);

CREATE TABLE security_detect_sign_in_history (
  id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  user_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('device','network')),
  value text NOT NULL,
  last_seen_at timestamptz NOT NULL,
  PRIMARY KEY (user_id,kind,value)
);
CREATE INDEX security_detect_sign_in_history_retention ON security_detect_sign_in_history(last_seen_at,id);

CREATE TABLE security_detect_mail_budget (
  id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  user_id uuid NOT NULL,
  hour timestamptz NOT NULL,
  sent integer NOT NULL CHECK (sent > 0),
  PRIMARY KEY (user_id,hour)
);
CREATE INDEX security_detect_mail_budget_retention ON security_detect_mail_budget(hour,id);
