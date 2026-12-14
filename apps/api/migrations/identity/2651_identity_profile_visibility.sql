ALTER TABLE directory_policy
  ADD COLUMN email_visibility text NOT NULL DEFAULT 'individual'
    CHECK (email_visibility IN ('individual','masked','hidden')),
  ADD COLUMN profile_visibility text NOT NULL DEFAULT 'individual'
    CHECK (profile_visibility IN ('individual','private')),
  ADD COLUMN visibility_changed_at timestamptz NOT NULL DEFAULT statement_timestamp();

ALTER TABLE users ADD COLUMN personal_data_updated_at timestamptz NOT NULL DEFAULT statement_timestamp();

CREATE FUNCTION mark_personal_data_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.personal_data_updated_at := statement_timestamp();
  RETURN NEW;
END $$;
CREATE TRIGGER mark_personal_data_update
BEFORE UPDATE OF email,name,job_title,avatar_data,email_visibility,profile_visibility,language,time_zone ON users
FOR EACH ROW WHEN ((OLD.email,OLD.name,OLD.job_title,OLD.avatar_data,OLD.email_visibility,OLD.profile_visibility,OLD.language,OLD.time_zone)
  IS DISTINCT FROM (NEW.email,NEW.name,NEW.job_title,NEW.avatar_data,NEW.email_visibility,NEW.profile_visibility,NEW.language,NEW.time_zone))
EXECUTE FUNCTION mark_personal_data_update();

CREATE FUNCTION directory_visible_email(person users, policy directory_policy, viewer uuid)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN person.id=viewer THEN person.email
    WHEN person.email_visibility='hidden' OR policy.email_visibility='hidden' THEN NULL
    WHEN person.email_visibility='masked' OR policy.email_visibility='masked' THEN left(person.email,1)||'***'
    ELSE person.email END
$$;
