-- An earlier rollout may have installed this check before the existing NULLs were converted.
ALTER TABLE users DROP CONSTRAINT IF EXISTS localization_users_language_present;
