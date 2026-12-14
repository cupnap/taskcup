ALTER TABLE audit_entries ALTER COLUMN actor_id DROP NOT NULL,
  ADD CONSTRAINT audit_identified_actor CHECK (actor_id IS NOT NULL OR via='system');
