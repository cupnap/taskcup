-- PostgreSQL runs localization_user_language before this trigger, so the
-- comparison sees the saved preference as well as the legacy ru/en value.
CREATE OR REPLACE TRIGGER mark_personal_data_update
BEFORE UPDATE OF email,name,job_title,avatar_data,email_visibility,profile_visibility,language,time_zone,
  language_preference,language_inherited ON users
FOR EACH ROW WHEN (
  (OLD.email,OLD.name,OLD.job_title,OLD.avatar_data,OLD.email_visibility,OLD.profile_visibility,
    OLD.language,OLD.time_zone,OLD.language_preference,OLD.language_inherited)
  IS DISTINCT FROM
  (NEW.email,NEW.name,NEW.job_title,NEW.avatar_data,NEW.email_visibility,NEW.profile_visibility,
    NEW.language,NEW.time_zone,NEW.language_preference,NEW.language_inherited)
)
EXECUTE FUNCTION mark_personal_data_update();
