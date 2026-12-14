-- Admission charges every applicable counter or none. Ordering locks by kind
-- keeps a request that shares an issue and a principal with another deadlock-free.
CREATE FUNCTION api_limit_admit(
  account uuid, session_key uuid, integration text, endpoint text, issue_key uuid, points integer
)
RETURNS TABLE(kind text, capacity integer, remaining integer, retry_ms integer, reset_at timestamptz)
LANGUAGE plpgsql AS $$
DECLARE
  policy api_limit_policy%ROWTYPE;
  user_limit jsonb;
  spec record;
  counter api_limit_counters%ROWTYPE;
  changes api_limit_counters[] := '{}';
  current_ms double precision := extract(epoch FROM clock_timestamp()) * 1000;
  hourly_reset double precision := (floor(current_ms / 3600000) + 1) * 3600000;
  available double precision;
  retry_at double precision;
  expiration double precision;
  priority double precision := 'Infinity';
  candidate_retry integer;
BEGIN
  SELECT * INTO STRICT policy FROM api_limit_policy WHERE singleton;
  user_limit := coalesce(policy.settings #> ARRAY['userOverrides',account::text],policy.settings->'user');
  FOR spec IN
    SELECT * FROM (VALUES
      ('burst', coalesce(integration,account::text) || '/' || endpoint, NULL::uuid,
        (policy.settings #>> '{burst,capacity}')::int, (policy.settings #>> '{burst,refillPerMinute}')::int, 0, 1),
      ('issue-short', issue_key::text, NULL::uuid, (policy.settings #>> '{issue,short}')::int, 0, 2000, 1),
      ('issue-long', issue_key::text, NULL::uuid, (policy.settings #>> '{issue,long}')::int, 0, 30000, 1),
      ('quota', integration, NULL::uuid, (policy.settings->>'pointsPerHour')::int, 0, 0, points),
      ('session', session_key::text, account,
        (policy.settings #>> '{session,capacity}')::int, (policy.settings #>> '{session,refillPerMinute}')::int, 0, 1),
      ('user', account::text, account,
        CASE WHEN user_limit='"blocked"' THEN 0 ELSE (user_limit->>'capacity')::int END,
        (user_limit->>'refillPerMinute')::int, 0, 1)
    ) AS limits(name,subject_id,owner_id,maximum,refill,window_ms,cost)
    WHERE subject_id IS NOT NULL AND maximum IS NOT NULL
      AND (owner_id IS NULL OR NOT ((policy.settings->'exemptUserIds') ? account::text))
    ORDER BY name
  LOOP
    LOOP
      INSERT INTO api_limit_counters VALUES (
        spec.name,spec.subject_id,spec.owner_id,policy.version,spec.maximum,current_ms,'{}',
        to_timestamp((current_ms + 3600000) / 1000),NULL
      ) ON CONFLICT ON CONSTRAINT api_limit_counters_pkey DO NOTHING;
      SELECT * INTO counter FROM api_limit_counters c
        WHERE c.kind=spec.name AND c.subject=spec.subject_id FOR UPDATE;
      EXIT WHEN FOUND;
    END LOOP;
    IF counter.version > policy.version THEN CONTINUE; END IF;
    -- A concurrent request may have locked and advanced this counter first.
    current_ms := greatest(current_ms,counter.measured_at,extract(epoch FROM clock_timestamp()) * 1000);
    hourly_reset := (floor(current_ms / 3600000) + 1) * 3600000;
    IF counter.version <> policy.version THEN
      counter.version := policy.version;
      counter.credit := spec.maximum;
      counter.measured_at := current_ms;
      counter.write_times := '{}';
      counter.restricted_until := NULL;
    END IF;
    IF spec.maximum = 0 THEN
      available := 0;
      retry_at := current_ms + 60000;
      expiration := retry_at;
    ELSIF spec.window_ms > 0 THEN
      counter.write_times := ARRAY(SELECT stamp FROM unnest(counter.write_times) AS stamp
        WHERE stamp > current_ms - spec.window_ms ORDER BY stamp);
      available := spec.maximum - cardinality(counter.write_times);
      retry_at := coalesce(counter.write_times[1], current_ms) + spec.window_ms;
      expiration := current_ms + spec.window_ms;
    ELSIF spec.name = 'quota' THEN
      available := CASE WHEN counter.measured_at < hourly_reset - 3600000 THEN spec.maximum ELSE counter.credit END;
      retry_at := hourly_reset;
      expiration := hourly_reset;
    ELSE
      available := least(spec.maximum,counter.credit + (current_ms-counter.measured_at) * spec.refill / 60000);
      retry_at := current_ms + greatest(0,spec.cost-available) * 60000 / spec.refill;
      expiration := current_ms + spec.maximum::double precision * 60000 / spec.refill;
    END IF;
    IF available < spec.cost THEN
      candidate_retry := greatest(1,ceil(retry_at-current_ms)::int);
      IF retry_ms IS NULL OR candidate_retry > retry_ms THEN
        kind := spec.name;
        capacity := spec.maximum;
        remaining := greatest(0,floor(available)::int);
        retry_ms := candidate_retry;
        reset_at := to_timestamp(retry_at / 1000);
      END IF;
      IF spec.owner_id IS NOT NULL THEN
        UPDATE api_limit_counters c SET restricted_until=to_timestamp(retry_at / 1000)
          WHERE c.kind=spec.name AND c.subject=spec.subject_id AND c.version=policy.version;
      END IF;
    ELSE
      counter.credit := available - spec.cost;
      counter.measured_at := current_ms;
      counter.expires_at := to_timestamp((expiration + 3600000) / 1000);
      counter.restricted_until := NULL;
      IF spec.window_ms > 0 THEN counter.write_times := array_append(counter.write_times,current_ms); END IF;
      changes := array_append(changes,counter);
      IF retry_ms IS NULL AND counter.credit / spec.maximum < priority THEN
        priority := counter.credit / spec.maximum;
        kind := spec.name;
        capacity := spec.maximum;
        remaining := floor(counter.credit)::int;
      END IF;
    END IF;
  END LOOP;
  IF retry_ms IS NULL THEN
    FOREACH counter IN ARRAY changes LOOP
      UPDATE api_limit_counters c SET version=counter.version, credit=counter.credit,
        measured_at=counter.measured_at, write_times=counter.write_times,
        expires_at=counter.expires_at, restricted_until=counter.restricted_until
      WHERE c.kind=counter.kind AND c.subject=counter.subject AND c.version<=counter.version;
    END LOOP;
  END IF;
  IF kind IS NOT NULL THEN RETURN NEXT; END IF;
END;
$$;
