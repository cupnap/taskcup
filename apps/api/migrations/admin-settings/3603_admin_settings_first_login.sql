CREATE FUNCTION admin_site_on_first_login() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.last_login_at IS NULL AND NEW.last_login_at IS NOT NULL AND NEW.site_onboarding_seen=0
    AND admin_site_setting('onboarding')='null'::jsonb THEN
    NEW.site_onboarding_seen := NULL;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER admin_site_on_first_login BEFORE UPDATE OF last_login_at ON users
  FOR EACH ROW EXECUTE FUNCTION admin_site_on_first_login();
