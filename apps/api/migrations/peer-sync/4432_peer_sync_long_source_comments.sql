ALTER TABLE issue_comments DROP CONSTRAINT issue_comments_body_check,
  ADD CONSTRAINT issue_comments_body_check CHECK (
    (length(btrim(body))>0 OR source_empty AND body_doc IS NOT NULL)
    AND (body_doc IS NOT NULL OR body_plain OR length(body)<=32767)
  ) NOT VALID;
