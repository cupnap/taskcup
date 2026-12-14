-- A NOT VALID check still applies to updates. Add it only after the legacy
-- rows have IDs, then validate it and promote it to a column constraint.
INSERT INTO core_backfills(name,constraint_relation,constraint_name,required_column,waits_for)
  SELECT 'rest.require_numeric_ids.'||relation,relation::regclass,relation||'_rest_id_check','rest_id',
    'rest.numeric_ids.'||relation
  FROM unnest(ARRAY['projects','boards','board_sprints','project_components','release_versions',
    'issues','issue_comments','worklog_entries','issue_links']) AS tables(relation);
