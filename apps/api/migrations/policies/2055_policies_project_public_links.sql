ALTER TABLE query_saved_filters DROP CONSTRAINT query_saved_filters_check,
  ADD CHECK (share_kind='public' OR (share_kind='project')=(project_id IS NOT NULL));
ALTER TABLE dashboards DROP CONSTRAINT dashboards_check,
  ADD CHECK (
    (share_kind IN ('private','all') AND project_id IS NULL AND group_id IS NULL)
    OR (share_kind='public' AND group_id IS NULL)
    OR (share_kind='project' AND project_id IS NOT NULL AND group_id IS NULL)
    OR (share_kind='group' AND project_id IS NULL AND group_id IS NOT NULL)
  );
