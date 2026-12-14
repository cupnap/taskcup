ALTER TABLE mail_notification_templates
  DROP CONSTRAINT mail_notification_templates_language_check,
  ADD CONSTRAINT mail_notification_templates_language_check CHECK (localization_supported_language(language));

ALTER TABLE mail_template_overrides
  DROP CONSTRAINT mail_template_overrides_language_check,
  ADD CONSTRAINT mail_template_overrides_language_check CHECK (localization_supported_language(language));

INSERT INTO mail_notification_templates(kind,language)
SELECT kind, locale FROM (VALUES ('notification'), ('digest')) AS defaults(kind)
CROSS JOIN unnest(ARRAY['en','es','de','ja','fr','pt-BR','ru','it','nl','pl','tr','id','zh-CN','fa','cs']) locale
ON CONFLICT DO NOTHING;
