-- The issue number is known before the project key is resolved. Leading with
-- it also bounds point lookups immediately after a project import.
CREATE INDEX issues_by_number_project ON issues(number,project_id) INCLUDE (id)
  WHERE deleted_at IS NULL;
