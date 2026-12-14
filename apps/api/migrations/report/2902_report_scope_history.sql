-- Fix-version issue history stores name/ID snapshots as JSON-encoded strings.
-- Historical reports select by immutable ID across renames and both sides of a removal.
CREATE FUNCTION report_version_snapshot(value jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE PARALLEL SAFE RETURNS NULL ON NULL INPUT AS $$
  SELECT CASE
    WHEN jsonb_typeof(value)='array' THEN value
    WHEN jsonb_typeof(value)='string' AND pg_input_is_valid(value #>> '{}','jsonb') THEN (value #>> '{}')::jsonb
    ELSE '[]'::jsonb
  END
$$;
