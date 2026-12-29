CREATE TABLE views_project_sections (
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  sections text[] NOT NULL
);
