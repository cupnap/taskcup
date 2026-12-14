CREATE TABLE security_detect_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  enabled boolean NOT NULL DEFAULT true,
  dlp_enabled boolean NOT NULL DEFAULT true,
  window_minutes smallint NOT NULL DEFAULT 15 CHECK (window_minutes BETWEEN 1 AND 1440),
  login_threshold integer NOT NULL DEFAULT 5 CHECK (login_threshold BETWEEN 2 AND 1000),
  delete_threshold integer NOT NULL DEFAULT 10 CHECK (delete_threshold BETWEEN 1 AND 1000),
  export_threshold integer NOT NULL DEFAULT 1000 CHECK (export_threshold BETWEEN 1 AND 1000000),
  permission_threshold integer NOT NULL DEFAULT 1 CHECK (permission_threshold BETWEEN 1 AND 1000),
  recipient_ids uuid[] NOT NULL DEFAULT '{}'
);
INSERT INTO security_detect_settings DEFAULT VALUES;

CREATE TABLE security_detect_signals (
  id uuid PRIMARY KEY,
  at timestamptz NOT NULL,
  kind text NOT NULL CHECK (kind IN ('massExport','massDelete','suspiciousLogin','permissionChange','dlp')),
  subject text NOT NULL,
  weight integer NOT NULL CHECK (weight > 0)
);
CREATE INDEX security_detect_signal_window ON security_detect_signals(kind,subject,at DESC,id DESC) INCLUDE(weight);
CREATE INDEX security_detect_signal_retention ON security_detect_signals(at,id);

CREATE TABLE security_detect_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  kind text NOT NULL CHECK (kind IN ('massExport','massDelete','suspiciousLogin','permissionChange','dlp')),
  severity text NOT NULL CHECK (severity IN ('medium','high','critical')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','investigating','resolved','dismissed')),
  actor_id uuid,
  subject text NOT NULL,
  project_id uuid,
  issue_id uuid,
  comment_id uuid,
  evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence)='object')
);
CREATE INDEX security_detect_alert_time ON security_detect_alerts(created_at DESC,id DESC);
CREATE INDEX security_detect_alert_kind ON security_detect_alerts(kind,created_at DESC,id DESC);
CREATE INDEX security_detect_alert_status ON security_detect_alerts(status,created_at DESC,id DESC);
CREATE INDEX security_detect_alert_actor ON security_detect_alerts(actor_id,created_at DESC,id DESC);
CREATE INDEX security_detect_alert_subject ON security_detect_alerts(kind,subject,created_at DESC);

CREATE TABLE security_detect_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  alert_id uuid NOT NULL REFERENCES security_detect_alerts(id) ON DELETE CASCADE,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor_id uuid,
  status text NOT NULL CHECK (status IN ('open','investigating','resolved','dismissed')),
  version integer NOT NULL CHECK (version > 0),
  UNIQUE (alert_id,version)
);
