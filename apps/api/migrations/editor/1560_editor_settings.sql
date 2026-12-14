CREATE TABLE editor_settings (
  project_id uuid PRIMARY KEY REFERENCES projects ON DELETE CASCADE,
  description_renderer text NOT NULL DEFAULT 'rich' CHECK (description_renderer IN ('rich','plain')),
  comment_renderer text NOT NULL DEFAULT 'rich' CHECK (comment_renderer IN ('rich','plain')),
  updated_at timestamptz NOT NULL DEFAULT now()
);
