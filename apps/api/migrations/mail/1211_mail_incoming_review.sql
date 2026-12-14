ALTER TABLE mail_inbox_logs ADD COLUMN sender_authenticated boolean;

CREATE FUNCTION mail_clear_address_verification() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM mail_verified_addresses WHERE user_id=NEW.id;
  DELETE FROM mail_verification_challenges WHERE user_id=NEW.id;
  RETURN NEW;
END;
$$;

CREATE TRIGGER mail_email_changed AFTER UPDATE OF email ON users
FOR EACH ROW WHEN (OLD.email IS DISTINCT FROM NEW.email)
EXECUTE FUNCTION mail_clear_address_verification();

DELETE FROM mail_verified_addresses v USING users u WHERE v.user_id=u.id AND v.email<>u.email;
DELETE FROM mail_verification_challenges c USING users u WHERE c.user_id=u.id AND c.email<>u.email;
