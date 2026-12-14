CREATE TABLE mail_notification_templates (
  kind text NOT NULL CHECK (kind IN ('notification','digest')),
  language text NOT NULL CHECK (language IN ('ru','en')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  template jsonb CHECK (jsonb_typeof(template) = 'object'),
  PRIMARY KEY (kind,language)
);

INSERT INTO mail_notification_templates(kind,language) VALUES
  ('notification','ru'),('notification','en'),('digest','ru'),('digest','en');
