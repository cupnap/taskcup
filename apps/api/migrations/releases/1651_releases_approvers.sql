CREATE TABLE release_approvers (
  version_id uuid NOT NULL REFERENCES release_versions ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  description text NOT NULL DEFAULT '',
  state text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting','approved','declined')),
  reason text CHECK (state='declined' OR reason IS NULL),
  PRIMARY KEY (version_id,user_id)
);
