-- Issue types belong to exactly one project. A type-limited global field
-- therefore overlaps only those project-wide fields that contain its types.
CREATE FUNCTION customfield_contexts_overlap(a_projects uuid[],a_types uuid[],b_projects uuid[],b_types uuid[])
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN cardinality(a_types)>0 AND cardinality(b_types)>0 THEN a_types && b_types
    WHEN cardinality(a_types)>0 AND cardinality(b_projects)>0 THEN
      EXISTS(SELECT FROM issue_types WHERE id=ANY(a_types) AND project_id=ANY(b_projects))
    WHEN cardinality(b_types)>0 AND cardinality(a_projects)>0 THEN
      EXISTS(SELECT FROM issue_types WHERE id=ANY(b_types) AND project_id=ANY(a_projects))
    ELSE cardinality(a_projects)=0 OR cardinality(b_projects)=0 OR a_projects && b_projects
  END
$$;
CREATE INDEX customfield_name ON customfield_definitions(lower(name));

-- Older catalogs accepted duplicate names. Retain their definitions and
-- values, suffixing only names that would still be ambiguous after upgrade.
DO $$
DECLARE
  row customfield_definitions;
  candidate text;
  suffix integer;
BEGIN
  FOR row IN SELECT * FROM customfield_definitions ORDER BY id LOOP
    candidate := row.name;
    suffix := 1;
    WHILE EXISTS(
      SELECT FROM customfield_definitions d
      WHERE d.id<>row.id AND (suffix>1 OR d.id<row.id) AND lower(d.name)=lower(candidate)
        AND customfield_contexts_overlap(
          CASE WHEN row.owner_project_id IS NULL THEN row.project_ids ELSE ARRAY[row.owner_project_id] END,row.type_ids,
          CASE WHEN d.owner_project_id IS NULL THEN d.project_ids ELSE ARRAY[d.owner_project_id] END,d.type_ids)
    ) LOOP
      suffix := suffix+1;
      candidate := left(row.name,117-length(suffix::text))||' ('||suffix||')';
    END LOOP;
    IF candidate<>row.name THEN UPDATE customfield_definitions SET name=candidate WHERE id=row.id; END IF;
  END LOOP;
END
$$;
