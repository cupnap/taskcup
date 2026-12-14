-- First setup starts in English until the administrator chooses the workspace language.
UPDATE admin_site_settings SET language_preference='en'
WHERE singleton AND version=1 AND language_preference IS NULL AND settings->>'language'='ru'
  AND NOT EXISTS (SELECT FROM users);
