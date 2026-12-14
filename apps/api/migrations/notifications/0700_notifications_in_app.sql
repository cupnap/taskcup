CREATE TABLE notification_state (
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  unread_count integer NOT NULL DEFAULT 0 CHECK (unread_count >= 0),
  preferences jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES notification_state ON DELETE CASCADE,
  issue_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  first_event_at timestamptz NOT NULL,
  last_event_at timestamptz NOT NULL,
  read_at timestamptz
);
CREATE INDEX notifications_list ON notifications(user_id,last_event_at DESC,id DESC);
CREATE INDEX notifications_unread ON notifications(user_id,last_event_at DESC,id DESC) WHERE read_at IS NULL;
CREATE INDEX notifications_group ON notifications(user_id,issue_id,actor_id,first_event_at DESC);
CREATE INDEX notifications_retention ON notifications(last_event_at,id);

CREATE TABLE notification_events (
  id uuid PRIMARY KEY,
  delivered_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
CREATE INDEX notification_events_retention ON notification_events(delivered_at,id);

CREATE TABLE notification_changes (
  event_id uuid NOT NULL REFERENCES notification_events,
  user_id uuid NOT NULL,
  notification_id uuid NOT NULL REFERENCES notifications ON DELETE CASCADE,
  event_at timestamptz NOT NULL,
  event_position bigint NOT NULL,
  changes jsonb NOT NULL,
  PRIMARY KEY (event_id,user_id)
);
CREATE INDEX notification_changes_group ON notification_changes(notification_id,event_at,event_position,event_id);
