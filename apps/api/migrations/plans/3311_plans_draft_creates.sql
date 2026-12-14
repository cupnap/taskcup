CREATE TABLE plan_draft_creates (
  scenario_id uuid NOT NULL REFERENCES plan_scenarios ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  author_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  issue jsonb NOT NULL,
  sprint_id uuid,
  position integer GENERATED ALWAYS AS IDENTITY,
  PRIMARY KEY (scenario_id,id)
);
