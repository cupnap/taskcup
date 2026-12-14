CREATE TABLE plan_planning_resources (
  plan_id uuid PRIMARY KEY REFERENCES plans ON DELETE CASCADE,
  snapshot jsonb NOT NULL
);
