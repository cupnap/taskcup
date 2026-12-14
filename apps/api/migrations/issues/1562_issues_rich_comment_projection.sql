-- Legacy text retains its storage limit. Rich comments have already been
-- validated by document text, before separators and labels are projected.
-- Every existing row satisfies the preceding, stricter check.
ALTER TABLE issue_comments DROP CONSTRAINT issue_comments_body_check,
  ADD CONSTRAINT issue_comments_body_check
    CHECK (length(btrim(body)) > 0 AND (body_doc IS NOT NULL OR length(body) <= 20000)) NOT VALID;
