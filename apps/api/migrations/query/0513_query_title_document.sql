-- Preserve unstemmed title lexemes for prefix matching and ranking.
ALTER TABLE issues ADD COLUMN query_title_document tsvector GENERATED ALWAYS AS (
  setweight(to_tsvector('pg_catalog.simple', title), 'A')
) STORED;
DROP INDEX query_issue_title_prefix;
CREATE INDEX query_issue_title_prefix ON issues USING gin(query_title_document)
  WHERE deleted_at IS NULL;
