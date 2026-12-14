ALTER TABLE webhook_deliveries ADD COLUMN ready boolean NOT NULL DEFAULT false;

-- Only unfinished deliveries occupy a position in each of their issue streams.
CREATE TABLE webhook_stream_entries (
  subscription_id uuid NOT NULL,
  issue_id uuid NOT NULL,
  sequence bigint NOT NULL REFERENCES webhook_deliveries(sequence) ON DELETE CASCADE,
  PRIMARY KEY (subscription_id,issue_id,sequence)
);
CREATE INDEX webhook_stream_delivery ON webhook_stream_entries(sequence);

CREATE FUNCTION webhook_promote(candidates bigint[]) RETURNS void LANGUAGE sql AS $$
  UPDATE webhook_deliveries d SET ready=true
  WHERE d.sequence=ANY(candidates) AND NOT d.ready AND d.status IN ('pending','retry','running')
    AND NOT EXISTS (
      SELECT FROM unnest(d.issue_ids) issue(id)
      WHERE EXISTS (SELECT FROM webhook_stream_entries prior
        WHERE prior.subscription_id=d.subscription_id AND prior.issue_id=issue.id AND prior.sequence<d.sequence)
    );
$$;

CREATE FUNCTION webhook_register_streams() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO webhook_stream_entries(subscription_id,issue_id,sequence)
    SELECT DISTINCT d.subscription_id,i.id,d.sequence FROM added d CROSS JOIN LATERAL unnest(d.issue_ids) i(id)
    WHERE d.status IN ('pending','retry','running');

  -- Of all new positions in a stream, only its first can become eligible.
  PERFORM webhook_promote(ARRAY(
    SELECT min(d.sequence) FROM added d CROSS JOIN LATERAL unnest(d.issue_ids) i(id)
      WHERE d.status IN ('pending','retry','running') GROUP BY d.subscription_id,i.id
    UNION
    SELECT d.sequence FROM added d WHERE cardinality(d.issue_ids)=0 AND d.status IN ('pending','retry','running')
  ));
  RETURN NULL;
END $$;

CREATE FUNCTION webhook_advance_streams() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM updated WHERE status NOT IN ('pending','retry','running')) THEN RETURN NULL; END IF;
  DELETE FROM webhook_stream_entries e USING updated d
    WHERE d.status NOT IN ('pending','retry','running') AND e.sequence=d.sequence;
  PERFORM webhook_promote(ARRAY(
    SELECT DISTINCT head.sequence FROM (
      SELECT DISTINCT d.subscription_id,i.id FROM updated d CROSS JOIN LATERAL unnest(d.issue_ids) i(id)
      WHERE d.status NOT IN ('pending','retry','running')
    ) stream CROSS JOIN LATERAL (
      SELECT sequence FROM webhook_stream_entries e
      WHERE e.subscription_id=stream.subscription_id AND e.issue_id=stream.id ORDER BY sequence LIMIT 1
    ) head
  ));
  RETURN NULL;
END $$;

INSERT INTO webhook_stream_entries
  SELECT DISTINCT subscription_id,issue_id,sequence FROM webhook_deliveries CROSS JOIN LATERAL unnest(issue_ids) i(issue_id)
  WHERE status IN ('pending','retry','running');
SELECT webhook_promote(ARRAY(
  SELECT min(sequence) FROM webhook_stream_entries GROUP BY subscription_id,issue_id
  UNION SELECT sequence FROM webhook_deliveries WHERE cardinality(issue_ids)=0 AND status IN ('pending','retry','running')
));

CREATE TRIGGER webhook_queue_insert AFTER INSERT ON webhook_deliveries REFERENCING NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION webhook_register_streams();
CREATE TRIGGER webhook_queue_finish AFTER UPDATE ON webhook_deliveries REFERENCING NEW TABLE AS updated
  FOR EACH STATEMENT EXECUTE FUNCTION webhook_advance_streams();

CREATE INDEX webhook_ready_due ON webhook_deliveries(subscription_id,available_at,sequence)
  WHERE ready AND status IN ('pending','retry');
CREATE INDEX webhook_ready_recent ON webhook_deliveries(subscription_id,created_at DESC,sequence DESC)
  WHERE ready AND status='pending';

CREATE TABLE webhook_claim_slots (
  slot integer PRIMARY KEY,
  delivery_id uuid UNIQUE REFERENCES webhook_deliveries ON DELETE SET NULL
);
INSERT INTO webhook_claim_slots(slot,delivery_id)
  SELECT row_number() OVER (ORDER BY sequence),id FROM webhook_deliveries WHERE status='running';
INSERT INTO webhook_claim_slots(slot) SELECT generate_series(1,16) ON CONFLICT DO NOTHING;

CREATE FUNCTION webhook_release_slot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE webhook_claim_slots SET delivery_id=NULL WHERE delivery_id=OLD.id;
  RETURN NULL;
END $$;
CREATE TRIGGER webhook_release_slot AFTER UPDATE OF status ON webhook_deliveries
  FOR EACH ROW WHEN (OLD.status='running' AND NEW.status<>'running') EXECUTE FUNCTION webhook_release_slot();

-- A ready-only scan replaces the old search through all unfinished deliveries.
DROP INDEX webhook_delivery_due;
DROP INDEX webhook_delivery_recent;
DROP INDEX webhook_stream_order;
DROP TABLE webhook_claim_schedule;
