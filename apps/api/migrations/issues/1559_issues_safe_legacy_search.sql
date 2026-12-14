-- Rebuild the legacy search projection without unchecked display names.
-- Readers use this projection on demand while the worker is pending.
CREATE OR REPLACE FUNCTION issue_legacy_search_text(document jsonb, issue uuid) RETURNS text LANGUAGE sql STABLE PARALLEL SAFE AS $projection$
  WITH RECURSIVE tree(node, position) AS (
    SELECT document, ARRAY[]::bigint[]
    UNION ALL
    SELECT child.node, tree.position || child.position
    FROM tree CROSS JOIN LATERAL jsonb_array_elements(tree.node->'content') WITH ORDINALITY child(node, position)
  )
  SELECT trim(coalesce(string_agg(CASE node->>'type'
    WHEN 'text' THEN node->>'text'
    WHEN 'mention' THEN '@…'
    WHEN 'emoji' THEN coalesce(node #>> '{attrs,text}',node #>> '{attrs,shortName}')
    WHEN 'status' THEN node #>> '{attrs,text}'
    WHEN 'date' THEN to_char(to_timestamp((node #>> '{attrs,timestamp}')::double precision / 1000)
      AT TIME ZONE 'UTC','YYYY-MM-DD')
    WHEN 'mediaInline' THEN a.name
    WHEN 'media' THEN a.name
    WHEN 'taskItem' THEN E'\n' || CASE WHEN node #>> '{attrs,state}'='DONE' THEN '☑ ' ELSE '☐ ' END
    WHEN 'expand' THEN E'\n' || coalesce(node #>> '{attrs,title}','')
    WHEN 'tableCell' THEN ' | '
    WHEN 'tableHeader' THEN ' | '
    WHEN 'tableRow' THEN E'\n'
    WHEN 'paragraph' THEN E'\n'
    WHEN 'heading' THEN E'\n'
    WHEN 'codeBlock' THEN E'\n'
    WHEN 'hardBreak' THEN E'\n'
    ELSE '' END, '' ORDER BY position), ''), E' \n\t')
  FROM tree
  LEFT JOIN issue_attachments a ON a.issue_id=issue AND node->>'type' IN ('media','mediaInline')
    AND a.id::text=lower(node #>> '{attrs,id}')
$projection$;

INSERT INTO core_backfills(name,completed_at) VALUES
  ('issues.legacy_issue_search',CASE WHEN EXISTS (SELECT FROM issues) THEN NULL ELSE now() END),
  ('issues.legacy_comment_search',CASE WHEN EXISTS (SELECT FROM issue_comments) THEN NULL ELSE now() END);
