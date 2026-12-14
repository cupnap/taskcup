ALTER TABLE security_detect_attachment_scans
  ADD COLUMN extractor_failures integer NOT NULL DEFAULT 0,
  ADD COLUMN pages_checked integer,
  ADD COLUMN pages_total integer,
  DROP CONSTRAINT security_detect_attachment_scans_reason_check,
  ADD CONSTRAINT security_detect_attachment_scans_reason_check CHECK (
    reason IN ('tooLarge','timeout','unsupportedType','parseError','extractorUnavailable','ocrUnavailable','ocrQuota','embeddedDocument')
  ) NOT VALID;

ALTER TABLE security_detect_settings ADD COLUMN alert_on_partial_scan boolean NOT NULL DEFAULT true;
