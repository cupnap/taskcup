-- PostgreSQL's russian configuration uses english_stem for ASCII words and
-- russian_stem for Cyrillic words, including when both occur in one document.
ALTER TABLE issues ADD COLUMN query_document tsvector GENERATED ALWAYS AS (
  setweight(to_tsvector('pg_catalog.russian', title), 'A') ||
  setweight(to_tsvector('pg_catalog.russian', description), 'B')
) STORED;
ALTER TABLE issue_comments ADD COLUMN query_document tsvector GENERATED ALWAYS AS (
  setweight(to_tsvector('pg_catalog.russian', body), 'C')
) STORED;

CREATE INDEX query_issues_fts ON issues USING gin(query_document) WHERE deleted_at IS NULL;
CREATE INDEX query_comments_fts ON issue_comments USING gin(query_document);
CREATE INDEX query_history_old ON issue_history(field, old_value, issue_id)
  WHERE field IN ('statusId','typeId','priorityId','assigneeId','resolvedAt','dueDate');
CREATE INDEX query_history_new ON issue_history(field, new_value, issue_id)
  WHERE field IN ('statusId','typeId','priorityId','assigneeId','resolvedAt','dueDate');
