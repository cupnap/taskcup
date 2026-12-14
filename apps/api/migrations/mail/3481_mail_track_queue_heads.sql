-- Owners take turns per lane. A dispatched owner moves to the back of its lane. An owner whose
-- head becomes due joins just ahead of the current front, so a new owner is served in the current
-- window instead of after every waiting owner; an owner already served in this round keeps its
-- later position. Owners that joined the front are served in arrival order: by the dispatch turn
-- they joined at, and the latest first among those that joined between the same two dispatches.
-- Arrivals cannot starve an earlier owner: every other claim takes the owner that has waited longest.
CREATE FUNCTION mail_queue_front(owner_lane text) RETURNS bigint LANGUAGE sql RETURN
  coalesce((SELECT min(last_dispatch) FROM mail_delivery_queue_heads WHERE lane=owner_lane AND due),mail_queue_turn());

-- Where an owner whose head becomes due joins its lane. joined_turn and joined_order record when its
-- mail was written; without them the owner joins now.
CREATE FUNCTION mail_queue_join(owner_lane text,prior_dispatch bigint,joined_turn bigint,joined_order bigint,
  OUT last_dispatch bigint,OUT arrival bigint,OUT arrival_order bigint) LANGUAGE plpgsql AS $$
DECLARE
  front bigint := mail_queue_front(owner_lane);
BEGIN
  IF prior_dispatch>=front THEN
    last_dispatch := prior_dispatch;
    arrival := 9223372036854775807;
    arrival_order := 0;
  ELSE
    last_dispatch := front;
    arrival := coalesce(joined_turn,mail_queue_turn());
    arrival_order := coalesce(joined_order,-nextval('mail_delivery_arrival_turn'));
  END IF;
END
$$;

-- A rolling upgrade can still be building the concurrent owner index while
-- writers use the new trigger. Keep their refreshes queued until it is valid.
CREATE FUNCTION mail_dispatch_index_ready() RETURNS boolean LANGUAGE sql STABLE RETURN
  EXISTS (SELECT FROM pg_index WHERE indexrelid=to_regclass('mail_delivery_dispatch_ready') AND indisvalid);

-- Recomputes an owner's head from its nearest finite delivery and reports whether it could. It never
-- waits: a head another transaction holds is left to the caller. A missing head is created under a
-- try-lock on the owner, so a creator does not wait for another one either; a transaction creates at
-- most 32 heads, which bounds the locks it holds, and leaves the rest to the caller.
CREATE FUNCTION try_refresh_mail_delivery_head(owner_lane text,owner_key text,dispatched boolean,joined_turn bigint,joined_order bigint)
RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  prior record;
  placed record;
  created integer;
  next_id uuid;
  next_ready timestamptz;
  next_due boolean;
BEGIN
  -- A snapshot older than the transaction cannot see the current head.
  IF current_setting('transaction_isolation')<>'read committed' OR NOT mail_dispatch_index_ready() THEN
    RETURN false;
  END IF;
  SELECT delivery_id,ready_at,due,due_since,last_dispatch,arrival,arrival_order INTO prior FROM mail_delivery_queue_heads
    WHERE lane=owner_lane AND queue_owner=owner_key FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN
    created := coalesce(nullif(current_setting('taskcup.mail_heads_created',true),''),'0')::integer;
    IF created>=32 OR EXISTS (SELECT FROM mail_delivery_queue_heads WHERE lane=owner_lane AND queue_owner=owner_key)
        OR NOT pg_try_advisory_xact_lock(hashtext('mail.queue.head'),hashtext(owner_lane||' '||owner_key)) THEN
      RETURN false;
    END IF;
    PERFORM set_config('taskcup.mail_heads_created',(created+1)::text,true);
    INSERT INTO mail_delivery_queue_heads(lane,queue_owner,last_dispatch) VALUES (owner_lane,owner_key,-9223372036854775808)
      ON CONFLICT DO NOTHING;
    SELECT delivery_id,ready_at,due,due_since,last_dispatch,arrival,arrival_order INTO prior FROM mail_delivery_queue_heads
      WHERE lane=owner_lane AND queue_owner=owner_key FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN
      RETURN false;
    END IF;
  END IF;

  SELECT d.id,d.available_at INTO next_id,next_ready FROM mail_delivery d
    WHERE d.queue_owner=owner_key AND
      mail_queue_lane(d.notice_owner_id,d.digest,d.bulk_project_id,d.security_kind,d.verify_address)=owner_lane
      AND d.state IN ('queued','retry') AND d.available_at<'infinity'
    ORDER BY d.available_at,d.id LIMIT 1;
  next_due := coalesce(next_ready<=clock_timestamp(),false);
  IF NOT dispatched AND (prior.delivery_id,prior.ready_at,prior.due) IS NOT DISTINCT FROM (next_id,next_ready,next_due) THEN
    RETURN true;
  END IF;
  IF dispatched THEN
    SELECT nextval('mail_delivery_dispatch_turn') AS last_dispatch,9223372036854775807::bigint AS arrival,
      0::bigint AS arrival_order INTO placed;
  ELSIF next_due AND NOT prior.due THEN
    SELECT * INTO placed FROM mail_queue_join(owner_lane,prior.last_dispatch,joined_turn,joined_order);
  ELSE
    SELECT prior.last_dispatch,prior.arrival,prior.arrival_order INTO placed;
  END IF;
  UPDATE mail_delivery_queue_heads SET delivery_id=next_id,ready_at=next_ready,due=next_due,
    due_since=CASE WHEN NOT next_due THEN NULL WHEN dispatched THEN clock_timestamp()
      WHEN prior.due THEN prior.due_since ELSE next_ready END,
    last_dispatch=placed.last_dispatch,arrival=placed.arrival,arrival_order=placed.arrival_order
  WHERE lane=owner_lane AND queue_owner=owner_key;
  RETURN true;
END
$$;

-- A writer refreshes the heads it can take without waiting and leaves the rest to the dispatcher,
-- so writers never wait for each other, for a claim or for the dispatcher on a head row.
CREATE FUNCTION refresh_mail_delivery_head(owner_lane text,owner_key text,dispatched boolean)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF NOT try_refresh_mail_delivery_head(owner_lane,owner_key,dispatched,NULL,NULL) THEN
    INSERT INTO mail_delivery_head_refreshes(lane,queue_owner,dispatched) VALUES (owner_lane,owner_key,dispatched);
  END IF;
END
$$;

-- Prepares dispatch without waiting: applies deferred refreshes by lane priority and then in the order
-- they were written, and marks heads whose time has come, earliest first, a bounded portion of each.
-- A refresh it cannot apply yet goes behind the others with its recorded arrival.
CREATE FUNCTION wake_mail_delivery_heads(portion integer,refresh_portion integer) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  deferred record;
  woken record;
  placed record;
BEGIN
  IF NOT mail_dispatch_index_ready() THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT FROM mail_delivery_head_refreshes) THEN
    FOR deferred IN
      WITH candidate AS MATERIALIZED (
        SELECT id,lane,queue_owner,dispatched,arrival,arrival_order FROM mail_delivery_head_refreshes
        ORDER BY lane<>'security',lane='bulk',id LIMIT refresh_portion FOR UPDATE SKIP LOCKED
      )
      SELECT lane,queue_owner,bool_or(dispatched) AS dispatched,array_agg(id) AS ids,
        (array_agg(arrival ORDER BY id))[1] AS arrival,(array_agg(arrival_order ORDER BY id))[1] AS arrival_order
      FROM candidate GROUP BY lane,queue_owner ORDER BY lane<>'security',lane='bulk',min(id)
    LOOP
      DELETE FROM mail_delivery_head_refreshes WHERE id=ANY(deferred.ids);
      IF NOT try_refresh_mail_delivery_head(deferred.lane,deferred.queue_owner,deferred.dispatched,
          deferred.arrival,deferred.arrival_order) THEN
        INSERT INTO mail_delivery_head_refreshes(lane,queue_owner,dispatched,arrival,arrival_order)
          VALUES (deferred.lane,deferred.queue_owner,deferred.dispatched,deferred.arrival,deferred.arrival_order);
      END IF;
    END LOOP;
  END IF;
  FOR woken IN
    SELECT lane,queue_owner,last_dispatch,ready_at FROM mail_delivery_queue_heads
    WHERE ready_at<=statement_timestamp() AND ready_at IS NOT NULL AND NOT due
    ORDER BY ready_at LIMIT portion FOR UPDATE SKIP LOCKED
  LOOP
    SELECT * INTO placed FROM mail_queue_join(woken.lane,woken.last_dispatch,NULL,NULL);
    UPDATE mail_delivery_queue_heads SET due=true,due_since=woken.ready_at,
      last_dispatch=placed.last_dispatch,arrival=placed.arrival,arrival_order=placed.arrival_order
    WHERE lane=woken.lane AND queue_owner=woken.queue_owner;
  END LOOP;
END
$$;

CREATE FUNCTION sync_updated_mail_delivery_heads() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  affected record;
BEGIN
  -- PostgreSQL can hash or merge this equijoin without statistics on the transition tables.
  FOR affected IN
    WITH changed AS MATERIALIZED (
      SELECT o.queue_owner AS old_owner,n.queue_owner AS new_owner,o.state AS old_state,n.state AS new_state,
        o.available_at AS old_due,n.available_at AS new_due,
        mail_queue_lane(o.notice_owner_id,o.digest,o.bulk_project_id,o.security_kind,o.verify_address) AS old_lane,
        mail_queue_lane(n.notice_owner_id,n.digest,n.bulk_project_id,n.security_kind,n.verify_address) AS new_lane
      FROM old_rows o FULL JOIN new_rows n USING (id)
    ), updated AS (
      SELECT * FROM changed
      WHERE (old_state IN ('queued','retry') OR new_state IN ('queued','retry'))
        AND (old_owner,old_state,old_due,old_lane) IS DISTINCT FROM (new_owner,new_state,new_due,new_lane)
    )
    SELECT lane,queue_owner,bool_or(dispatched) AS dispatched FROM (
      SELECT old_owner AS queue_owner,old_lane AS lane,coalesce(new_state='preparing',false) AS dispatched FROM updated
        WHERE old_state IN ('queued','retry') AND old_due<'infinity'
      UNION ALL
      SELECT new_owner,new_lane,false FROM updated WHERE new_state IN ('queued','retry') AND new_due<'infinity'
    ) affected_owners WHERE queue_owner IS NOT NULL GROUP BY lane,queue_owner ORDER BY queue_owner,lane
  LOOP
    PERFORM refresh_mail_delivery_head(affected.lane,affected.queue_owner,affected.dispatched);
  END LOOP;
  RETURN NULL;
END
$$;

CREATE FUNCTION sync_mail_delivery_heads() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  affected record;
  pending_select constant text := 'SELECT queue_owner,
    mail_queue_lane(notice_owner_id,digest,bulk_project_id,security_kind,verify_address) AS lane,
    false AS dispatched FROM %I WHERE state IN (''queued'',''retry'') AND available_at<''infinity''';
  changes text;
BEGIN
  changes := format(pending_select,CASE WHEN TG_OP='INSERT' THEN 'new_rows' ELSE 'old_rows' END);
  FOR affected IN EXECUTE 'SELECT lane,queue_owner,bool_or(dispatched) AS dispatched FROM ('||changes||') changed
    WHERE queue_owner IS NOT NULL GROUP BY lane,queue_owner ORDER BY queue_owner,lane'
  LOOP
    PERFORM refresh_mail_delivery_head(affected.lane,affected.queue_owner,affected.dispatched);
  END LOOP;
  RETURN NULL;
END
$$;

CREATE TRIGGER sync_mail_delivery_heads_insert AFTER INSERT ON mail_delivery
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION sync_mail_delivery_heads();
CREATE TRIGGER sync_mail_delivery_heads_update AFTER UPDATE ON mail_delivery
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION sync_updated_mail_delivery_heads();
CREATE TRIGGER sync_mail_delivery_heads_delete AFTER DELETE ON mail_delivery
  REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION sync_mail_delivery_heads();

CREATE OR REPLACE FUNCTION register_mail_delivery_owner() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  project_key text;
  project uuid := NEW.bulk_project_id;
BEGIN
  IF NEW.notice_owner_id IS NOT NULL THEN
    NEW.queue_owner := 'user:'||NEW.notice_owner_id;
    RETURN NEW;
  END IF;
  IF project IS NULL AND NOT NEW.digest THEN
    project_key := NEW.items #>> '{0,projectId}';
    IF pg_input_is_valid(project_key,'uuid') THEN
      project := project_key::uuid;
    ELSIF NEW.issue_id IS NOT NULL THEN
      SELECT project_id INTO project FROM issues WHERE id=NEW.issue_id;
    END IF;
  END IF;
  NEW.queue_owner := CASE WHEN project IS NOT NULL THEN 'project:'||project ELSE 'user:'||NEW.user_id END;
  RETURN NEW;
END
$$;

-- Live leases of an owner in a lane, counted up to cap (NULL counts all). A dead worker's leases do not count.
-- A seek on the lease index (3487) between the owner's live and endless leases, in that index's order: the
-- function body runs as a generic plan, and only this shape keeps it off a scan of every lease in flight.
CREATE FUNCTION mail_owner_occupied(owner_lane text,owner_key text,cap integer) RETURNS bigint LANGUAGE sql STABLE RETURN
  (SELECT count(*) FROM (
    SELECT FROM mail_delivery active JOIN mail_delivery_workers worker ON worker.id=active.claim_worker_id
    WHERE (active.queue_owner,mail_queue_lane(active.notice_owner_id,active.digest,active.bulk_project_id,active.security_kind,active.verify_address),
        active.lease_until)>(owner_key,owner_lane,statement_timestamp())
      AND (active.queue_owner,mail_queue_lane(active.notice_owner_id,active.digest,active.bulk_project_id,active.security_kind,active.verify_address),
        active.lease_until)<(owner_key,owner_lane,'infinity'::timestamptz)
      AND active.state IN ('preparing','sending') AND worker.alive_until>statement_timestamp()
    ORDER BY active.queue_owner,
      mail_queue_lane(active.notice_owner_id,active.digest,active.bulk_project_id,active.security_kind,active.verify_address),active.lease_until
    LIMIT cap) occupied);

-- Whether an owner has a free delivery slot in its lane. Security mail has no owner quota.
CREATE FUNCTION mail_owner_under_quota(owner_lane text,owner_key text,quota integer) RETURNS boolean LANGUAGE sql STABLE RETURN
  owner_lane='security' OR mail_owner_occupied(owner_lane,owner_key,quota)<quota;

-- The claim's chosen letter is locked by a writer: continue over the lane's due heads in the order the
-- claim chose by (turn order, or the longest wait), and lock the first free head row and letter, each by
-- primary key. Every step reads the next head through that order's index (LIMIT 1 in index order),
-- whatever the statistics say, and the walk stops at the first owner it can serve.
CREATE FUNCTION claim_mail_unlocked_head(owner_lane text,quota integer,oldest boolean)
RETURNS TABLE(queue_owner_id text,delivery_id uuid) LANGUAGE plpgsql AS $$
DECLARE
  candidate record;
  letter record;
  started boolean := false;
BEGIN
  LOOP
    IF NOT started AND oldest THEN
      SELECT h.queue_owner,h.delivery_id,h.due_since INTO candidate FROM mail_delivery_queue_heads h
        WHERE h.lane=owner_lane AND h.due ORDER BY h.lane,h.due_since,h.queue_owner LIMIT 1;
    ELSIF NOT started THEN
      SELECT h.queue_owner,h.delivery_id,h.last_dispatch,h.arrival,h.arrival_order INTO candidate FROM mail_delivery_queue_heads h
        WHERE h.lane=owner_lane AND h.due ORDER BY h.lane,h.last_dispatch,h.arrival,h.arrival_order,h.queue_owner LIMIT 1;
    ELSIF oldest THEN
      SELECT h.queue_owner,h.delivery_id,h.due_since INTO candidate FROM mail_delivery_queue_heads h
        WHERE h.lane=owner_lane AND h.due AND (h.due_since,h.queue_owner)>(candidate.due_since,candidate.queue_owner)
        ORDER BY h.lane,h.due_since,h.queue_owner LIMIT 1;
    ELSE
      SELECT h.queue_owner,h.delivery_id,h.last_dispatch,h.arrival,h.arrival_order INTO candidate FROM mail_delivery_queue_heads h
        WHERE h.lane=owner_lane AND h.due AND (h.last_dispatch,h.arrival,h.arrival_order,h.queue_owner)>
          (candidate.last_dispatch,candidate.arrival,candidate.arrival_order,candidate.queue_owner)
        ORDER BY h.lane,h.last_dispatch,h.arrival,h.arrival_order,h.queue_owner LIMIT 1;
    END IF;
    EXIT WHEN NOT FOUND;
    started := true;
    CONTINUE WHEN NOT mail_owner_under_quota(owner_lane,candidate.queue_owner,quota);
    PERFORM FROM mail_delivery_queue_heads h WHERE h.lane=owner_lane AND h.queue_owner=candidate.queue_owner
      AND h.delivery_id=candidate.delivery_id AND h.due FOR UPDATE SKIP LOCKED;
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
