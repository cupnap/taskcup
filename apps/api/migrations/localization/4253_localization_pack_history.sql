CREATE TABLE localization_language_pack_history (
  locale text NOT NULL CHECK (localization_supported_language(locale)),
  revision integer NOT NULL,
  operation text NOT NULL CHECK (operation IN ('install', 'remove', 'rollback')),
  actor_id uuid REFERENCES users(id) ON DELETE SET NULL,
  recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  messages jsonb CHECK (jsonb_typeof(messages) = 'object'),
  changed_keys text[] NOT NULL,
  PRIMARY KEY (locale, revision)
);

INSERT INTO localization_language_pack_history (locale,revision,operation,messages,changed_keys)
SELECT p.locale,s.version,'install',p.messages,ARRAY(SELECT jsonb_object_keys(p.messages))
FROM localization_language_packs p CROSS JOIN admin_site_settings s;
