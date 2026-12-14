CREATE TABLE localization_system_field_labels (
  locale text PRIMARY KEY CHECK (localization_supported_language(locale)),
  version integer NOT NULL CHECK (version>0),
  labels jsonb NOT NULL CHECK (jsonb_typeof(labels)='object')
);

CREATE FUNCTION localization_field_labels(language text) RETURNS jsonb
LANGUAGE sql STABLE PARALLEL SAFE STRICT AS $$
  SELECT coalesce((SELECT labels FROM localization_system_field_labels WHERE locale=language),'{}'::jsonb)
$$;

CREATE FUNCTION localization_mail_pack(language text) RETURNS jsonb
LANGUAGE sql STABLE PARALLEL SAFE STRICT AS $$
  SELECT localization_server_pack(language,'mail') ||
    coalesce((SELECT jsonb_object_agg('mail.template.'||key,value)
      FROM jsonb_each_text(localization_field_labels(language))),'{}'::jsonb)
$$;
