CREATE FUNCTION policy_rule_projects(rule jsonb) RETURNS SETOF uuid LANGUAGE sql STABLE AS $$
  SELECT p.id FROM projects p WHERE NOT (rule->'exceptProjectIds' ? p.id::text) AND (
    (jsonb_array_length(rule->'projectIds')=0 AND jsonb_array_length(rule->'classifications')=0)
    OR rule->'projectIds' ? p.id::text OR rule->'classifications' ? p.classification)
$$;

CREATE OR REPLACE FUNCTION policy_blocked_projects(operation text) RETURNS SETOF uuid LANGUAGE sql STABLE AS $$
  SELECT DISTINCT target FROM policy_settings, jsonb_array_elements(data_rules) rule,
    LATERAL policy_rule_projects(rule) target WHERE rule->'blocks' ? operation
$$;

CREATE FUNCTION policy_app_blocked(app plugin_installations) RETURNS SETOF uuid LANGUAGE sql STABLE AS $$
  SELECT DISTINCT target FROM policy_settings, jsonb_array_elements(data_rules) rule,
    LATERAL policy_rule_projects(rule) target WHERE
    (coalesce(jsonb_array_length(rule->'appKeys'),0)=0 OR rule->'appKeys' ? app.key)
    AND (rule->'blocks' ? 'apps' OR (rule->'blocks' ? 'spreadsheets' AND
      (rule->'appKeys' ? app.key OR app.manifest->>'dataAccess'='spreadsheet')))
$$;

CREATE FUNCTION policy_app_projects(app plugin_installations) RETURNS uuid[] LANGUAGE sql STABLE STRICT AS $$
  WITH blocked AS MATERIALIZED (SELECT policy_app_blocked(app) AS id)
  SELECT CASE WHEN NOT EXISTS(SELECT FROM blocked) THEN app.project_ids ELSE
    ARRAY(SELECT p.id FROM projects p WHERE (app.project_ids IS NULL OR p.id=ANY(app.project_ids))
      AND p.id NOT IN (SELECT id FROM blocked)) END
$$;
