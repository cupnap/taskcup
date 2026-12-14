-- Keep repairs made through SQL visible to replicas that missed a settings event.
CREATE FUNCTION policy_next_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.version := OLD.version + 1;
  RETURN NEW;
END
$$;
CREATE TRIGGER policy_settings_revision BEFORE UPDATE ON policy_settings
  FOR EACH ROW EXECUTE FUNCTION policy_next_version();
