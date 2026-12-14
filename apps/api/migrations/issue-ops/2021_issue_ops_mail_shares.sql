CREATE TABLE issue_ops_mail_shares (
  delivery_id uuid PRIMARY KEY REFERENCES mail_delivery ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  credential jsonb NOT NULL,
  address_hash bytea NOT NULL,
  message text NOT NULL CHECK (length(message)<=2000)
);
