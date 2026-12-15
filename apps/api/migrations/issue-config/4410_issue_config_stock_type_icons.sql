-- Persist the presentation of stock types in the existing icon field.
-- Future project projections copy it from the catalogue.
WITH defaults(key,icon) AS (VALUES ('story','bookmark'),('bug','bug')),
updated AS (
  UPDATE issue_type_catalogue c SET icon=d.icon
  FROM defaults d JOIN localization_stock_constants s ON s.kind='type' AND s.key=d.key
  WHERE c.name=s.canonical_name AND c.level='standard' AND c.icon IS NULL
  RETURNING c.id,c.icon
)
UPDATE issue_types t SET icon=u.icon FROM updated u
WHERE t.catalogue_id=u.id AND t.icon IS NULL;
