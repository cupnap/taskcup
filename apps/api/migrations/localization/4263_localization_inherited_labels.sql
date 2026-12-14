-- A rename removes inherited names while retaining explicit localized overrides and descriptions.
CREATE FUNCTION localization_strip_stock_names(translations jsonb, stock jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT coalesce(jsonb_object_agg(locale,label) FILTER (WHERE label<>'{}'::jsonb), '{}'::jsonb)
  FROM (
    SELECT locale, CASE WHEN stock->locale->>'name'=label->>'name' THEN label-'name' ELSE label END AS label
    FROM jsonb_each(translations) AS localized(locale,label)
  ) names
$$;

-- Legacy catalogues stored a complete locale bundle with explicit overrides overlaid.
-- Match the inherited entries by name and leave sparse or ambiguous bundles alone.
CREATE FUNCTION localization_inherited_bundle(constant_kind text, translated jsonb)
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT min(key) FROM (
    SELECT stock.key FROM localization_stock_constants stock
    CROSS JOIN LATERAL jsonb_each(stock.translations) AS localized(locale,label)
    WHERE stock.kind=constant_kind AND translated ?& ARRAY(SELECT jsonb_object_keys(stock.translations))
      AND translated->locale->>'name'=label->>'name'
    GROUP BY stock.key ORDER BY count(*) DESC FETCH FIRST ROW WITH TIES
  ) best HAVING count(*)=1
$$;

UPDATE issue_type_catalogue c SET translations=localization_strip_stock_names(c.translations,l.translations)
FROM localization_stock_constants l
WHERE l.kind='type' AND c.name<>l.canonical_name AND l.key=localization_inherited_bundle('type',c.translations);
UPDATE issue_priorities c SET translations=localization_strip_stock_names(c.translations,l.translations)
FROM localization_stock_constants l
WHERE l.kind='priority' AND c.name<>l.canonical_name AND l.key=localization_inherited_bundle('priority',c.translations);
DROP FUNCTION localization_inherited_bundle(text,jsonb);

UPDATE issue_resolutions c SET translations=localization_strip_stock_names(c.translations,l.translations)
FROM localization_stock_constants l
WHERE l.kind='resolution' AND c.legacy_key=l.key AND c.name<>l.canonical_name;
UPDATE issue_statuses s SET translations=localization_strip_stock_names(s.translations,l.translations)
FROM localization_stock_constants l WHERE l.kind='status' AND s.name<>l.canonical_name AND (
  s.translations @> l.translations OR EXISTS (
    SELECT FROM workflow_retired_statuses old WHERE old.id=s.id AND old.project_id=s.project_id AND old.name=l.canonical_name
  )
);

WITH repaired AS (
  SELECT w.project_id,s.id,s.name,s.translations
  FROM workflow_schemes w JOIN issue_statuses s USING(project_id)
  WHERE EXISTS (
    SELECT FROM workflow_retired_statuses old JOIN localization_stock_constants stock
      ON stock.kind='status' AND stock.canonical_name=old.name
    WHERE old.project_id=w.project_id AND old.id=s.id AND old.name<>s.name
  )
), definitions AS (
  SELECT w.project_id, d.slot,
    jsonb_set(d.definition,'{statuses}',jsonb_agg(
      CASE WHEN r.id IS NULL THEN e.status
        ELSE jsonb_set(e.status,'{translations}',r.translations) END ORDER BY e.ordinal
    )) AS definition
  FROM workflow_schemes w
  CROSS JOIN LATERAL (VALUES ('live',w.live),('draft',w.draft)) d(slot,definition)
  CROSS JOIN LATERAL jsonb_array_elements(d.definition->'statuses') WITH ORDINALITY e(status,ordinal)
  LEFT JOIN repaired r ON r.project_id=w.project_id AND r.id=(e.status->>'id')::uuid AND r.name=e.status->>'name'
    AND (d.slot='live' OR e.status->'translations'=(
      SELECT old.translations FROM workflow_retired_statuses old
      WHERE old.id=r.id AND old.project_id=r.project_id ORDER BY old.retired_at DESC LIMIT 1
    ))
  GROUP BY w.project_id,d.slot,d.definition
  HAVING bool_or(r.id IS NOT NULL)
)
UPDATE workflow_schemes w SET live=coalesce((
  SELECT definition FROM definitions WHERE project_id=w.project_id AND slot='live'
),w.live), draft=coalesce((
  SELECT definition FROM definitions WHERE project_id=w.project_id AND slot='draft'
),w.draft)
WHERE EXISTS (SELECT FROM definitions WHERE project_id=w.project_id);

-- Column titles can be edited independently of the original default board title.
UPDATE boards b SET stock_name=true
WHERE NOT b.stock_name AND b.name='Основная доска' AND b.kind='scrum' AND b.filter_id IS NULL;
