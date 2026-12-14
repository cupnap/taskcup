-- Restore the two-language storage projection before validating the user rows.
ALTER TABLE users
  DROP CONSTRAINT IF EXISTS localization_users_language_present,
  DROP CONSTRAINT users_language_check,
  ALTER COLUMN language DROP DEFAULT;
DROP TRIGGER IF EXISTS localization_user_language ON users;

UPDATE users SET
  language_preference=CASE WHEN NOT language_inherited AND language<>'und' THEN language END,
  language_inherited=language_inherited OR language IS NULL OR language='und',
  language=CASE WHEN admin_site_setting_text('language')='en' THEN 'en' ELSE 'ru' END
WHERE language IS NULL OR language NOT IN ('ru','en');

ALTER TABLE users
  ADD CONSTRAINT users_language_check CHECK (language IN ('ru','en')) NOT VALID,
  ALTER COLUMN language SET NOT NULL;
ALTER TABLE users VALIDATE CONSTRAINT users_language_check;

ALTER TABLE admin_site_settings ADD CONSTRAINT admin_site_settings_language_preference_check
  CHECK (localization_supported_language(language_preference));

CREATE OR REPLACE TRIGGER localization_user_language BEFORE INSERT OR UPDATE OF language,language_preference,language_inherited,deleted_at ON users
FOR EACH ROW EXECUTE FUNCTION localization_store_user_language();
