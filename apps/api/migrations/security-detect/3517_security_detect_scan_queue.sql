-- Attachment scans run as resumable jobs in slices. Projects take turns.
CREATE SEQUENCE security_detect_scan_dispatch;
CREATE TABLE security_detect_scan_owners (
  project_id uuid PRIMARY KEY,
  last_dispatch bigint NOT NULL DEFAULT 0
);
CREATE TABLE security_detect_attachment_scans (
  attachment_id uuid PRIMARY KEY,
  id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  issue_id uuid NOT NULL,
  project_id uuid NOT NULL,
  actor_id uuid,
  source_id uuid NOT NULL,
  source_at timestamptz NOT NULL,
  retroscan_id uuid,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','scanned','unscanned')),
  reason text CHECK (reason IN ('tooLarge','timeout','unsupportedType','parseError','ocrUnavailable','ocrQuota')),
  format text CHECK (format IN ('text','document','image')),
  encoding text,
  position bigint NOT NULL DEFAULT 0 CHECK (position >= 0),
  tail text NOT NULL DEFAULT '',
  extracted text,
  labels text[] NOT NULL DEFAULT '{}',
  rule_ids uuid[] NOT NULL DEFAULT '{}',
  spent_ms integer NOT NULL DEFAULT 0 CHECK (spent_ms >= 0),
  lease_until timestamptz,
  ready_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  CHECK (status<>'unscanned' OR reason IS NOT NULL),
  CHECK (status<>'scanned' OR reason IS NULL)
);
CREATE INDEX security_detect_scan_ready ON security_detect_attachment_scans(ready_at) WHERE status='queued';
CREATE INDEX security_detect_scan_issue ON security_detect_attachment_scans(issue_id);
CREATE INDEX security_detect_scan_retroscan ON security_detect_attachment_scans(retroscan_id) WHERE retroscan_id IS NOT NULL;
CREATE INDEX security_detect_scan_retention ON security_detect_attachment_scans(updated_at,id);

ALTER TABLE security_detect_settings
  ADD COLUMN ocr_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN ocr_daily_limit integer NOT NULL DEFAULT 200 CHECK (ocr_daily_limit BETWEEN 1 AND 100000);
CREATE TABLE security_detect_ocr_usage (
  id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  project_id uuid NOT NULL,
  day date NOT NULL,
  used integer NOT NULL CHECK (used > 0),
  PRIMARY KEY (project_id,day)
);
CREATE INDEX security_detect_ocr_usage_retention ON security_detect_ocr_usage(day,id);
