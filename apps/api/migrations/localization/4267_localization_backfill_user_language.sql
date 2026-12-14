-- An older 4266 added this check before the existing NULLs were converted.
-- Leave unrelated user writes available while rolling the compatibility fix forward.
ALTER TABLE users DROP CONSTRAINT IF EXISTS localization_users_language_present;
