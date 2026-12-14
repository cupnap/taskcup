-- Widen the storage grammar only. The configured creation policy is independent
-- of key resolution and does not change the identities of earlier projects.
ALTER TABLE projects DROP CONSTRAINT projects_key_check,
  ADD CONSTRAINT projects_key_check CHECK (key COLLATE "C" ~ '^[A-Z][A-Z0-9_]{1,254}$');
