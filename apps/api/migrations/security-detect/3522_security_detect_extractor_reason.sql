ALTER TABLE security_detect_attachment_scans DROP CONSTRAINT security_detect_attachment_scans_reason_check,
  ADD CONSTRAINT security_detect_attachment_scans_reason_check CHECK (
    reason IN ('tooLarge','timeout','unsupportedType','parseError','extractorUnavailable','ocrUnavailable','ocrQuota'));
