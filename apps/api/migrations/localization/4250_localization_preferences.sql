CREATE FUNCTION localization_supported_language(locale text) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT AS $$
  SELECT locale IN ('en','es','de','ja','fr','pt-BR','ru','it','nl','pl','tr','id','zh-CN','fa','cs')
$$;

ALTER TABLE users ALTER COLUMN language DROP DEFAULT,
  ADD COLUMN language_inherited boolean NOT NULL DEFAULT false,
  ADD COLUMN language_preference text CHECK (localization_supported_language(language_preference)),
  ADD COLUMN regional_formats jsonb,
  ADD COLUMN regional_formats_version integer NOT NULL DEFAULT 1;

UPDATE admin_site_settings
SET settings = settings || '{"regionalFormats":{"dateFormat":"locale","hourCycle":"locale","firstDayOfWeek":"locale"}}'
WHERE singleton;

CREATE TABLE localization_language_packs (
  locale text PRIMARY KEY CHECK (localization_supported_language(locale)),
  messages jsonb NOT NULL CHECK (jsonb_typeof(messages) = 'object'),
  query_messages jsonb NOT NULL DEFAULT '{}',
  mail_messages jsonb NOT NULL DEFAULT '{}'
);

ALTER TABLE admin_site_settings ADD COLUMN language_preference text;

CREATE OR REPLACE FUNCTION localization_site_language() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT coalesce(language_preference, settings->>'language') FROM admin_site_settings WHERE singleton
$$;

CREATE OR REPLACE FUNCTION localization_store_site_language() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE requested text := NEW.settings->>'language';
BEGIN
  IF requested IS DISTINCT FROM OLD.settings->>'language' THEN
    IF requested IN ('ru','en') THEN
      NEW.language_preference := NULL;
    ELSE
      NEW.language_preference := requested;
      NEW.settings := jsonb_set(NEW.settings,'{language}',OLD.settings->'language');
    END IF;
  ELSIF NEW.language_preference IS DISTINCT FROM OLD.language_preference
    AND NEW.language_preference IN ('ru','en') THEN
    NEW.settings := jsonb_set(NEW.settings,'{language}',to_jsonb(NEW.language_preference));
  END IF;
  RETURN NEW;
END
$$;

CREATE OR REPLACE TRIGGER localization_site_language BEFORE UPDATE OF settings,language_preference ON admin_site_settings
FOR EACH ROW EXECUTE FUNCTION localization_store_site_language();

CREATE OR REPLACE FUNCTION localization_user_language(stored text, inherited boolean) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN inherited OR stored IS NULL
    THEN localization_site_language() ELSE stored END
$$;

CREATE OR REPLACE FUNCTION localization_legacy_user_language(preferred text, previous text) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN preferred IN ('ru','en') THEN preferred
    WHEN previous IN ('ru','en') THEN previous
    WHEN admin_site_setting_text('language')='en' THEN 'en'
    ELSE 'ru'
  END
$$;

CREATE OR REPLACE FUNCTION localization_store_user_language() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE previous text;
BEGIN
  IF TG_OP='UPDATE' THEN
    previous := OLD.language;
    IF NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL THEN
      NEW.language := 'ru';
      NEW.language_preference := NULL;
      NEW.language_inherited := false;
      NEW.regional_formats := NULL;
      RETURN NEW;
    END IF;
  END IF;

  IF NEW.language IS NULL OR NEW.language='und' THEN
    -- An omitted INSERT value and writes from earlier builds both use the site language.
    IF TG_OP='UPDATE' THEN NEW.language_preference := NULL; END IF;
    NEW.language_inherited := NEW.language_preference IS NULL;
  ELSIF TG_OP='INSERT' OR NEW.language IS DISTINCT FROM previous THEN
    -- Master can choose either of its languages. An unchanged value from its
    -- full profile form must retain the stored preference.
    NEW.language_preference := CASE WHEN NEW.language NOT IN ('ru','en') THEN NEW.language END;
    NEW.language_inherited := false;
  ELSIF NEW.language_inherited IS NOT DISTINCT FROM OLD.language_inherited
    AND NEW.language_preference IS NOT DISTINCT FROM OLD.language_preference THEN
    RETURN NEW;
  END IF;

  IF NEW.language_inherited THEN
    NEW.language := localization_legacy_user_language(localization_site_language(),previous);
  ELSE
    NEW.language := localization_legacy_user_language(coalesce(NEW.language_preference,NEW.language),previous);
  END IF;
  RETURN NEW;
END
$$;

CREATE OR REPLACE TRIGGER localization_user_language BEFORE INSERT OR UPDATE OF language,language_preference,language_inherited,deleted_at ON users
FOR EACH ROW EXECUTE FUNCTION localization_store_user_language();
