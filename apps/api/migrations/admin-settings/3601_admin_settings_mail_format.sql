ALTER TABLE mail_preferences ADD COLUMN format text CHECK (format IN ('html','text'));
