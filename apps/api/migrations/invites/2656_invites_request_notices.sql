ALTER TABLE notifications ADD COLUMN access_request_id uuid,
  ADD CONSTRAINT notifications_access_request_id_fkey
    FOREIGN KEY (access_request_id) REFERENCES access_requests ON DELETE SET NULL NOT VALID,
  ADD CONSTRAINT notification_access_request_shape CHECK (
    access_request_id IS NULL OR (
      system_notice IS NOT NULL AND system_notice IN ('access-requests.review','access-requests.approved','access-requests.declined')
    )
  ) NOT VALID;

INSERT INTO core_backfills(name,constraint_relation,constraint_name) VALUES
  ('schema.notifications.access_request_fk','notifications','notifications_access_request_id_fkey'),
  ('schema.notifications.access_request_shape','notifications','notification_access_request_shape');
