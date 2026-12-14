CREATE TABLE security_detect_retroscan_attachments (
  retroscan_id uuid NOT NULL,
  attachment_id uuid NOT NULL,
  finding boolean,
  PRIMARY KEY (retroscan_id,attachment_id)
);
CREATE INDEX security_detect_retroscan_attachment_scan ON security_detect_retroscan_attachments(attachment_id)
  WHERE finding IS NULL;
CREATE INDEX security_detect_retroscan_attachment_result ON security_detect_retroscan_attachments(retroscan_id,attachment_id)
  WHERE finding IS NOT NULL;

WITH pending AS (
  INSERT INTO security_detect_retroscan_attachments(retroscan_id,attachment_id)
  SELECT s.retroscan_id,s.attachment_id FROM security_detect_attachment_scans s
  JOIN security_detect_retroscans r ON r.id=s.retroscan_id
  WHERE s.status='queued' AND r.state IN ('queued','running')
  RETURNING retroscan_id
), counts AS (
  SELECT retroscan_id,count(*) AS pending FROM pending GROUP BY retroscan_id
)
UPDATE security_detect_retroscans j SET processed=greatest(0,j.processed-counts.pending)
FROM counts WHERE j.id=counts.retroscan_id;
