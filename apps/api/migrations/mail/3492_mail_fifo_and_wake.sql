-- This step only runs after the dispatch index has finished building.
CREATE OR REPLACE FUNCTION mail_dispatch_index_ready() RETURNS boolean LANGUAGE sql IMMUTABLE RETURN true;

-- A new ready owner and an owner that just dispatched both take the next
-- ticket. An already-ready owner keeps its ticket when its letter changes.
CREATE OR REPLACE FUNCTION mail_queue_join(owner_lane text,prior_dispatch bigint,joined_turn bigint,joined_order bigint,
  OUT last_dispatch bigint,OUT arrival bigint,OUT arrival_order bigint) LANGUAGE plpgsql AS $$
BEGIN
  last_dispatch := CASE WHEN joined_order=0 AND joined_turn>prior_dispatch THEN joined_turn
    ELSE nextval('mail_delivery_dispatch_turn') END;
  arrival := 9223372036854775807;
  arrival_order := 0;
END
$$;

-- A writer that cannot publish the head reserves its place in the same FIFO
-- when the owner is already ready. Future mail joins when it becomes ready.
CREATE OR REPLACE FUNCTION refresh_mail_delivery_head(owner_lane text,owner_key text,dispatched boolean)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  next_ready timestamptz;
  written_at timestamptz;
BEGIN
  IF try_refresh_mail_delivery_head(owner_lane,owner_key,dispatched,NULL,NULL) THEN
    RETURN;
  END IF;
  SELECT d.available_at INTO next_ready FROM mail_delivery d
    WHERE d.queue_owner=owner_key AND
      mail_queue_lane(d.notice_owner_id,d.digest,d.bulk_project_id,d.security_kind,d.verify_address)=owner_lane
      AND d.state IN ('queued','retry') AND d.available_at<'infinity'
    ORDER BY d.available_at,d.id LIMIT 1;
  written_at := statement_timestamp();
  INSERT INTO mail_delivery_head_refreshes(lane,queue_owner,dispatched,arrival,arrival_order,ready_at)
    VALUES (owner_lane,owner_key,dispatched,nextval('mail_delivery_dispatch_turn'),
      CASE WHEN next_ready>written_at THEN 1 ELSE 0 END,greatest(written_at,next_ready));
END
$$;

CREATE OR REPLACE FUNCTION wake_mail_delivery_heads(portion integer,refresh_portion integer) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  lane_key text;
  deferred record;
  woken record;
  placed record;
BEGIN
  -- Each lane gets part of the budget and of the 32 head creations a wake
  -- transaction can make. Future or locked security letters cannot spend
  -- the slots needed by other lanes.
  FOREACH lane_key IN ARRAY ARRAY['security','transactional','bulk'] LOOP
    FOR deferred IN
      WITH candidate AS MATERIALIZED (
        SELECT id,queue_owner,dispatched,arrival,arrival_order FROM mail_delivery_head_refreshes
        WHERE lane=lane_key ORDER BY lane,ready_at,id
        LIMIT greatest(1,refresh_portion / CASE WHEN lane_key='security' THEN 2 ELSE 4 END) FOR UPDATE SKIP LOCKED
      )
      SELECT queue_owner,bool_or(dispatched) AS dispatched,array_agg(id) AS ids,
        (array_agg(arrival ORDER BY arrival_order<>0,arrival,id))[1] AS arrival,
        (array_agg(arrival_order ORDER BY arrival_order<>0,arrival,id))[1] AS arrival_order
      FROM candidate GROUP BY queue_owner ORDER BY min(id)
    LOOP
      DELETE FROM mail_delivery_head_refreshes WHERE id=ANY(deferred.ids);
      IF NOT try_refresh_mail_delivery_head(lane_key,deferred.queue_owner,deferred.dispatched,
          deferred.arrival,deferred.arrival_order) THEN
        INSERT INTO mail_delivery_head_refreshes(lane,queue_owner,dispatched,arrival,arrival_order,ready_at)
          VALUES (lane_key,deferred.queue_owner,deferred.dispatched,deferred.arrival,deferred.arrival_order,clock_timestamp());
      END IF;
    END LOOP;

    FOR woken IN
      SELECT lane,queue_owner,last_dispatch,ready_at FROM mail_delivery_queue_heads
      WHERE lane=lane_key AND ready_at<=statement_timestamp() AND ready_at IS NOT NULL AND NOT due
      ORDER BY lane,ready_at,queue_owner LIMIT greatest(1,portion / 3) FOR UPDATE SKIP LOCKED
    LOOP
      SELECT * INTO placed FROM mail_queue_join(woken.lane,woken.last_dispatch,NULL,NULL);
      UPDATE mail_delivery_queue_heads SET due=true,due_since=woken.ready_at,
        last_dispatch=placed.last_dispatch,arrival=placed.arrival,arrival_order=placed.arrival_order
      WHERE lane=woken.lane AND queue_owner=woken.queue_owner;
    END LOOP;
  END LOOP;
END
$$;
