-- Encrypted documents are reported as not checked; pictures inside documents are marked when image recognition is on.
-- Every stored reason already satisfies the previous, narrower check, so the wider one needs no validation pass
-- (which would hold the table lock for a full scan).
ALTER TABLE security_detect_attachment_scans
  DROP CONSTRAINT security_detect_attachment_scans_reason_check,
  ADD CONSTRAINT security_detect_attachment_scans_reason_check CHECK (
    reason IN ('tooLarge','timeout','unsupportedType','parseError','extractorUnavailable','ocrUnavailable','ocrQuota',
      'embeddedDocument','limitsExceeded','scanError','encrypted','imagesUnchecked','deleted')
  ) NOT VALID;
