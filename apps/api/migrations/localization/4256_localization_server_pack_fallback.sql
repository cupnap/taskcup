CREATE FUNCTION localization_server_pack(language text, family text) RETURNS jsonb
LANGUAGE sql STABLE PARALLEL SAFE STRICT AS $$
  SELECT coalesce((
    SELECT CASE family WHEN 'query' THEN query_messages WHEN 'mail' THEN mail_messages END
    FROM localization_language_packs WHERE locale=language
  ),'{}'::jsonb)
$$;
