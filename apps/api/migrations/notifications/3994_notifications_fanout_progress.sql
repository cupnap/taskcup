CREATE TABLE notification_fanouts (
  event_id uuid PRIMARY KEY REFERENCES notification_events ON DELETE CASCADE,
  after_user uuid NOT NULL
);
