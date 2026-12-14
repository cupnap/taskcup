CREATE TABLE push_devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  session_id uuid NOT NULL UNIQUE REFERENCES sessions ON DELETE CASCADE,
  endpoint_hash bytea NOT NULL UNIQUE CHECK (octet_length(endpoint_hash)=32),
  kinds text[] NOT NULL,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
CREATE INDEX push_devices_by_user ON push_devices(user_id,created_at,id);

CREATE FUNCTION push_remove_device_secret() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM integration_secrets WHERE namespace='push-device' AND reference=OLD.id::text;
  RETURN OLD;
END
$$;

CREATE TRIGGER push_remove_device_secret AFTER DELETE ON push_devices
  FOR EACH ROW EXECUTE FUNCTION push_remove_device_secret();
