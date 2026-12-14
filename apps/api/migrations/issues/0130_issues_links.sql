CREATE TABLE issue_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  target_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('blocks','relates','duplicates')),
  UNIQUE (source_id,target_id,kind),
  CHECK (source_id <> target_id),
  CHECK (kind <> 'relates' OR source_id < target_id)
);
CREATE INDEX issue_links_target ON issue_links(target_id);
