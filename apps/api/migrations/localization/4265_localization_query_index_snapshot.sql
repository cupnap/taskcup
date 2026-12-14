CREATE FUNCTION localization_query_index_language() RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  -- PostgreSQL rejects row-locking clauses in a read-only transaction even in
  -- an unused CASE arm. The read-only snapshot already pins the index state.
  IF current_setting('transaction_read_only')::boolean THEN
    RETURN (SELECT active FROM query_index_language WHERE singleton);
  END IF;
  RETURN (SELECT active FROM query_index_language WHERE singleton FOR KEY SHARE);
END
$$;
