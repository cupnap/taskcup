WITH resolved AS (
  SELECT h.id, l.id AS link_id, h.old_value <> 'null'::jsonb AS removing,
    CASE WHEN l.source_id=h.issue_id THEN l.target_id ELSE l.source_id END AS other_id,
    CASE WHEN l.source_id=h.issue_id THEN l.kind
      ELSE CASE l.kind WHEN 'blocks' THEN 'blockedBy' WHEN 'duplicates' THEN 'duplicatedBy' ELSE l.kind END
    END AS direction
  FROM issue_history h
  JOIN issue_links l ON l.id::text=coalesce(h.new_value->>'id',h.old_value->>'id')
    AND h.issue_id IN (l.source_id,l.target_id)
  WHERE h.field='link' AND coalesce(h.new_value->>'issueId',h.old_value->>'issueId') IS NULL
), changes AS (
  SELECT id,removing,jsonb_build_object('id',link_id,'kind',direction,'issueId',other_id) AS value
  FROM resolved
)
UPDATE issue_history h
SET old_value=CASE WHEN c.removing THEN c.value ELSE h.old_value END,
    new_value=CASE WHEN c.removing THEN h.new_value ELSE c.value END
FROM changes c WHERE c.id=h.id;
