CREATE TABLE bulk_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential jsonb NOT NULL,
  kind text NOT NULL CHECK (kind IN ('edit','transition','move','delete','archive','watch','unwatch','create')),
  operation jsonb,
  notify boolean NOT NULL,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','completed','cancelled','failed')),
  total integer NOT NULL CHECK (total BETWEEN 0 AND 1000),
  processed integer NOT NULL DEFAULT 0 CHECK (processed BETWEEN 0 AND total),
  succeeded integer NOT NULL DEFAULT 0 CHECK (succeeded BETWEEN 0 AND processed),
  attempts integer NOT NULL DEFAULT 0,
  ready_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX bulk_tasks_ready_idx ON bulk_tasks (updated_at,id)
  WHERE state IN ('queued','running');
CREATE INDEX bulk_tasks_actor_idx ON bulk_tasks (actor_id);

CREATE TABLE bulk_task_items (
  task_id uuid NOT NULL REFERENCES bulk_tasks(id) ON DELETE CASCADE,
  item_index integer NOT NULL CHECK (item_index BETWEEN 0 AND 999),
  issue_id uuid,
  project_id uuid,
  error_code text,
  writer_xid xid8,
  events jsonb NOT NULL DEFAULT '[]'::jsonb,
  PRIMARY KEY (task_id,item_index),
  CHECK ((issue_id IS NULL) = (project_id IS NULL))
);
