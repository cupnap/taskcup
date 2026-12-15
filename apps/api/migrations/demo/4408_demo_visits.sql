CREATE TABLE demo_visits (
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE RESTRICT,
  project_id uuid NOT NULL UNIQUE REFERENCES projects ON DELETE RESTRICT,
  expires_at timestamptz NOT NULL,
  idle_expires_at timestamptz NOT NULL,
  writes_left int NOT NULL CHECK (writes_left >= 0),
  CHECK (idle_expires_at <= expires_at)
);
CREATE INDEX demo_visits_by_idle_expiry ON demo_visits(idle_expires_at, user_id);

CREATE TABLE demo_people (
  visit_id uuid NOT NULL REFERENCES demo_visits(user_id) ON DELETE CASCADE,
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE RESTRICT
);
CREATE INDEX demo_people_by_visit ON demo_people(visit_id, user_id);
