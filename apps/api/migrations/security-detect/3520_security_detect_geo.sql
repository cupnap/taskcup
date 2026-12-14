ALTER TABLE security_detect_sign_in_history DROP CONSTRAINT security_detect_sign_in_history_kind_check,
  ADD CONSTRAINT security_detect_sign_in_history_kind_check CHECK (kind IN ('device','network','country','asn'));
CREATE TABLE security_detect_sign_in_locations (
  user_id uuid PRIMARY KEY,
  id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  at timestamptz NOT NULL,
  latitude double precision NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude double precision NOT NULL CHECK (longitude BETWEEN -180 AND 180)
);
CREATE INDEX security_detect_sign_in_location_retention ON security_detect_sign_in_locations(at,id);
