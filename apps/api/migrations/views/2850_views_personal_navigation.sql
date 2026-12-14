CREATE TABLE views_navigation (
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('project','board','dashboard','filter')),
  target_id uuid NOT NULL,
  visited_at timestamptz,
  starred boolean NOT NULL DEFAULT false,
  PRIMARY KEY(user_id,kind,target_id)
);
CREATE INDEX views_navigation_recent ON views_navigation(user_id,visited_at DESC,kind,target_id)
  WHERE visited_at IS NOT NULL;
CREATE INDEX views_navigation_starred ON views_navigation(user_id,kind,target_id)
  WHERE starred;

CREATE TABLE views_sidebar (
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  sections text[] NOT NULL
);
