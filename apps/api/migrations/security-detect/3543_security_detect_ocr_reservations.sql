CREATE TABLE security_detect_ocr_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  day date NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX security_detect_ocr_reservations_project
  ON security_detect_ocr_reservations(project_id,day,expires_at);
CREATE INDEX security_detect_ocr_reservations_expiry
  ON security_detect_ocr_reservations(expires_at,id);
