-- A document a parser cannot survive is rejected for its limits; a scan the worker cannot finish
-- or save ends with its own reason instead of retrying forever. Retroscans count what they could not check.
ALTER TABLE security_detect_attachment_scans
  ADD COLUMN failures integer NOT NULL DEFAULT 0,
  DROP CONSTRAINT security_detect_attachment_scans_reason_check,
  ADD CONSTRAINT security_detect_attachment_scans_reason_check CHECK (
    reason IN ('tooLarge','timeout','unsupportedType','parseError','extractorUnavailable','ocrUnavailable','ocrQuota',
      'embeddedDocument','limitsExceeded','scanError')
  ) NOT VALID;

ALTER TABLE security_detect_retroscans ADD COLUMN unscanned bigint NOT NULL DEFAULT 0;
ALTER TABLE security_detect_retroscan_attachments ADD COLUMN unscanned boolean NOT NULL DEFAULT false;
