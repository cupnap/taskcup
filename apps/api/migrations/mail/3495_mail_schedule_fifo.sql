ALTER TABLE mail_delivery_head_refreshes
  ADD COLUMN joined_at timestamptz,
  ADD COLUMN delivery_id uuid,
  ADD COLUMN delivery_ready_at timestamptz;

-- A scheduled head joins at ready_at, without a write when the time comes.
-- An already eligible owner keeps due_since until it dispatches or stops being ready.
CREATE FUNCTION try_refresh_mail_delivery_head(owner_lane text,owner_key text,dispatched boolean,
    deferred mail_delivery_head_refreshes DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  prior mail_delivery_queue_heads;
  created integer;
  next_id uuid;
  next_ready timestamptz;
  observed_at timestamptz;
  position_at timestamptz;
  reserved_at timestamptz;
BEGIN
  IF current_setting('transaction_isolation')<>'read committed' THEN
    RETURN false;
  END IF;
  SELECT * INTO prior FROM mail_delivery_queue_heads
    WHERE lane=owner_lane AND queue_owner=owner_key FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN
    created := coalesce(nullif(current_setting('taskcup.mail_heads_created',true),''),'0')::integer;
    IF created>=32 OR EXISTS (SELECT FROM mail_delivery_queue_heads WHERE lane=owner_lane AND queue_owner=owner_key)
        OR NOT pg_try_advisory_xact_lock(hashtext('mail.queue.head'),hashtext(owner_lane||' '||owner_key)) THEN
      RETURN false;
    END IF;
  END IF;

  SELECT d.id,d.available_at INTO next_id,next_ready FROM mail_delivery d
    WHERE d.queue_owner=owner_key AND
      mail_queue_lane(d.notice_owner_id,d.digest,d.bulk_project_id,d.security_kind,d.verify_address)=owner_lane
      AND d.state IN ('queued','retry') AND d.available_at<'infinity'
    ORDER BY d.available_at,d.id LIMIT 1;
  observed_at := clock_timestamp();
  IF next_ready<=observed_at THEN
    -- Older deferred rows only have ready_at. New rows reserve a position for
    -- the specific delivery and schedule visible to the writer that deferred them.
    IF (deferred.delivery_id,deferred.delivery_ready_at)=(next_id,next_ready) THEN
      reserved_at := deferred.joined_at;
    ELSIF deferred.delivery_ready_at IS NULL THEN
      reserved_at := coalesce(deferred.joined_at,nullif(deferred.ready_at,'-infinity'));
    END IF;
    position_at := greatest(next_ready,least(observed_at,reserved_at));
    IF NOT dispatched AND prior.ready_at<=observed_at THEN
      position_at := least(position_at,coalesce(prior.due_since,prior.ready_at));
    END IF;
  END IF;

  IF prior.queue_owner IS NULL THEN
    IF next_id IS NULL THEN
      RETURN true;
    END IF;
    PERFORM set_config('taskcup.mail_heads_created',(created+1)::text,true);
    INSERT INTO mail_delivery_queue_heads(lane,queue_owner,delivery_id,ready_at,due,due_since)
      VALUES (owner_lane,owner_key,next_id,next_ready,position_at IS NOT NULL,position_at)
      ON CONFLICT DO NOTHING;
    RETURN FOUND;
  END IF;
  IF (prior.delivery_id,prior.ready_at,coalesce(prior.due_since,prior.ready_at))
      IS DISTINCT FROM (next_id,next_ready,coalesce(position_at,next_ready)) THEN
    UPDATE mail_delivery_queue_heads SET delivery_id=next_id,ready_at=next_ready,
      due=(position_at IS NOT NULL),due_since=position_at
    WHERE lane=owner_lane AND queue_owner=owner_key;
  END IF;
  RETURN true;
END
$$;

CREATE OR REPLACE FUNCTION refresh_mail_delivery_head(owner_lane text,owner_key text,dispatched boolean)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  next_id uuid;
  next_ready timestamptz;
  joined_at timestamptz;
BEGIN
  IF try_refresh_mail_delivery_head(owner_lane,owner_key,dispatched) THEN
    RETURN;
  END IF;
  SELECT d.id,d.available_at INTO next_id,next_ready FROM mail_delivery d
    WHERE d.queue_owner=owner_key AND
      mail_queue_lane(d.notice_owner_id,d.digest,d.bulk_project_id,d.security_kind,d.verify_address)=owner_lane
      AND d.state IN ('queued','retry') AND d.available_at<'infinity'
    ORDER BY d.available_at,d.id LIMIT 1;
  joined_at := greatest(clock_timestamp(),next_ready);
  INSERT INTO mail_delivery_head_refreshes(lane,queue_owner,dispatched,ready_at,joined_at,delivery_id,delivery_ready_at)
    VALUES (owner_lane,owner_key,dispatched,joined_at,joined_at,next_id,coalesce(next_ready,'infinity'));
END
$$;

CREATE FUNCTION wake_mail_delivery_heads(refresh_portion integer) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  lane_key text;
  deferred mail_delivery_head_refreshes;
BEGIN
  -- Keep part of the budget for every lane. Plan the bounded seek against the
  -- current size so a session warmed on an empty queue cannot keep a seq scan.
  FOREACH lane_key IN ARRAY ARRAY['security','transactional','bulk'] LOOP
    FOR deferred IN EXECUTE $seek$
      SELECT * FROM mail_delivery_head_refreshes WHERE lane=$1
      ORDER BY ready_at,id LIMIT $2 FOR UPDATE SKIP LOCKED
    $seek$ USING lane_key,greatest(1,refresh_portion / CASE WHEN lane_key='security' THEN 2 ELSE 4 END)
    LOOP
      IF try_refresh_mail_delivery_head(lane_key,deferred.queue_owner,deferred.dispatched,deferred) THEN
        DELETE FROM mail_delivery_head_refreshes WHERE id=deferred.id;
      ELSE
        UPDATE mail_delivery_head_refreshes
          SET ready_at=greatest(ready_at,clock_timestamp()),joined_at=coalesce(joined_at,ready_at)
          WHERE id=deferred.id;
      END IF;
    END LOOP;
  END LOOP;
END
$$;

-- A claim's first letter is locked by a writer. Continue in the same FIFO order,
-- pinning the head and letter by primary key so unrelated writers never block us.
CREATE FUNCTION claim_mail_unlocked_head(owner_lane text,quota integer)
RETURNS TABLE(queue_owner_id text,delivery_id uuid) LANGUAGE plpgsql AS $$
DECLARE
  candidate record;
  letter record;
  after_at timestamptz := '-infinity';
  after_owner text := '';
BEGIN
  LOOP
    SELECT h.queue_owner,h.delivery_id,coalesce(h.due_since,h.ready_at) AS turn_at
      INTO candidate FROM mail_delivery_queue_heads h
      WHERE h.lane=owner_lane AND h.ready_at IS NOT NULL
        AND coalesce(h.due_since,h.ready_at)<=statement_timestamp()
        AND (coalesce(h.due_since,h.ready_at),h.queue_owner)>(after_at,after_owner)
      ORDER BY h.lane,coalesce(h.due_since,h.ready_at),h.queue_owner LIMIT 1;
    EXIT WHEN NOT FOUND;
    after_at := candidate.turn_at;
    after_owner := candidate.queue_owner;
    CONTINUE WHEN NOT mail_owner_under_quota(owner_lane,candidate.queue_owner,quota);
    PERFORM FROM mail_delivery_queue_heads h WHERE h.lane=owner_lane AND h.queue_owner=candidate.queue_owner
      AND h.delivery_id=candidate.delivery_id AND coalesce(h.due_since,h.ready_at)<=statement_timestamp()
      FOR UPDATE SKIP LOCKED;
    CONTINUE WHEN NOT FOUND;
    SELECT d.id,d.queue_owner,d.state,d.available_at,
      mail_queue_lane(d.notice_owner_id,d.digest,d.bulk_project_id,d.security_kind,d.verify_address) AS lane
      INTO letter FROM mail_delivery d WHERE d.id=candidate.delivery_id FOR UPDATE SKIP LOCKED;
    CONTINUE WHEN NOT FOUND OR letter.queue_owner IS DISTINCT FROM candidate.queue_owner OR letter.lane<>owner_lane
      OR letter.state NOT IN ('queued','retry') OR letter.available_at>statement_timestamp();
    queue_owner_id := candidate.queue_owner;
    delivery_id := letter.id;
    RETURN NEXT;
    RETURN;
  END LOOP;
END
$$;
