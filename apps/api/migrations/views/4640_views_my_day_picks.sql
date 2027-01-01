CREATE TABLE views_my_day_picks (
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  picked_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (user_id,issue_id)
);
CREATE INDEX views_my_day_picks_issue ON views_my_day_picks(issue_id);
