-- A coordinate on the board's working calendar. Differences between two
-- coordinates count working days, with partial first and last days in local time.
CREATE FUNCTION board_working_time(at_time timestamptz, zone text, workdays int[], holidays date[])
RETURNS numeric LANGUAGE sql STABLE PARALLEL SAFE STRICT AS $$
  WITH local_day AS (
    SELECT at_time AT TIME ZONE zone AS moment
  ), weekday AS (
    SELECT moment::date AS day, extract(isodow FROM moment)::int AS dow,
      (moment::date-(extract(isodow FROM moment)::int-1)-date '0001-01-01')/7 AS weeks,
      moment::date::timestamp AT TIME ZONE zone AS midnight,
      (moment::date+1)::timestamp AT TIME ZONE zone AS next_midnight
    FROM local_day
  )
  SELECT (weeks::bigint*cardinality(workdays) +
    (SELECT count(*) FROM unnest(workdays) w WHERE w<dow) -
    (SELECT count(*) FROM unnest(holidays) h WHERE h<day AND extract(isodow FROM h)::int=ANY(workdays))
  )*86400::numeric + CASE WHEN dow=ANY(workdays) AND NOT day=ANY(holidays)
    THEN 86400*extract(epoch FROM at_time-midnight) / NULLIF(extract(epoch FROM next_midnight-midnight),0)
    ELSE 0 END
  FROM weekday
$$;
