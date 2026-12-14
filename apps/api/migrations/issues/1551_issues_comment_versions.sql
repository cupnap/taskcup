-- A constant default is stored in the catalog, so existing comments are not rewritten.
ALTER TABLE issue_comments ADD COLUMN body_version integer NOT NULL DEFAULT 1;
