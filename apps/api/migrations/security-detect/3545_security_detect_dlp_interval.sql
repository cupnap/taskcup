-- Content checking skips only what was written while it was off: a changed threshold no longer drops
-- uploads and comments that still wait for delivery. A file deleted before its scan is recorded as deleted.
ALTER TABLE security_detect_settings
  ADD COLUMN dlp_off_from timestamptz NOT NULL DEFAULT '-infinity',
  ADD COLUMN dlp_on_from timestamptz NOT NULL DEFAULT '-infinity';

-- Every stored reason satisfies the narrower check it replaces.
ALTER TABLE security_detect_attachment_scans
  DROP CONSTRAINT security_detect_attachment_scans_reason_check,
  ADD CONSTRAINT security_detect_attachment_scans_reason_check CHECK (
    reason IN ('tooLarge','timeout','unsupportedType','parseError','extractorUnavailable','ocrUnavailable','ocrQuota',
      'embeddedDocument','limitsExceeded','scanError','encrypted','imagesUnchecked','deleted')
  ) NOT VALID;

-- A restarted scan remembers the scan it replaces, so it revises that scan's alert.
ALTER TABLE security_detect_attachment_scans ADD COLUMN replaces_source_id uuid;
