ALTER TABLE plugin_installations ADD COLUMN environment text NOT NULL DEFAULT 'production'
  CHECK (environment IN ('production','staging','development'));
ALTER TABLE plugin_operations ADD COLUMN environment text NOT NULL DEFAULT 'production',
  ADD CONSTRAINT plugin_operations_environment_check CHECK (environment IN ('production','staging','development')) NOT VALID;

CREATE OR REPLACE FUNCTION policy_app_blocked(app plugin_installations) RETURNS SETOF uuid LANGUAGE sql STABLE AS $$
  SELECT DISTINCT target FROM policy_settings, jsonb_array_elements(data_rules) rule,
    LATERAL policy_rule_projects(rule) target WHERE
    (coalesce(jsonb_array_length(rule->'appKeys'),0)=0 OR rule->'appKeys' ? app.key OR rule->'appKeys' ? (app.manifest->>'key'))
    AND (rule->'blocks' ? 'apps' OR (rule->'blocks' ? 'spreadsheets' AND
      (rule->'appKeys' ? app.key OR rule->'appKeys' ? (app.manifest->>'key') OR app.manifest->>'dataAccess'='spreadsheet')))
$$;
