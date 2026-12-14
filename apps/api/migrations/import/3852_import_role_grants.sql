ALTER TABLE import_settings
  ADD COLUMN allow_project_role_grants boolean NOT NULL DEFAULT false;
