CREATE TABLE notification_custom_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  description text NOT NULL DEFAULT '',
  archived boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1
);
