CREATE TABLE policy_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  version integer NOT NULL DEFAULT 1,
  anonymous boolean NOT NULL DEFAULT false,
  ip_allowlist text[] NOT NULL DEFAULT '{}',
  outgoing_domains text[] NOT NULL DEFAULT '{}',
  data_rules jsonb NOT NULL DEFAULT '[]',
  authentication_rules jsonb NOT NULL DEFAULT '[]'
);
INSERT INTO policy_settings DEFAULT VALUES;

ALTER TABLE projects ADD COLUMN classification text
  CHECK (classification IN ('public','internal','confidential','restricted'));

CREATE TABLE policy_guests (
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects ON DELETE RESTRICT
);

-- Empty inclusion lists cover the site. Explicit projects and classifications form a union.
-- Exceptions apply to this rule only, so an overlapping denial remains effective.
CREATE FUNCTION policy_blocked_projects(operation text) RETURNS SETOF uuid LANGUAGE sql STABLE AS $$
  SELECT DISTINCT p.id FROM policy_settings s
    CROSS JOIN LATERAL jsonb_to_recordset(s.data_rules)
      AS r(blocks text[], "projectIds" uuid[], classifications text[], "exceptProjectIds" uuid[])
    JOIN projects p ON NOT p.id=ANY(r."exceptProjectIds") AND
      ((cardinality(r."projectIds")=0 AND cardinality(r.classifications)=0)
        OR p.id=ANY(r."projectIds") OR p.classification=ANY(r.classifications))
    WHERE operation=ANY(r.blocks)
$$;
