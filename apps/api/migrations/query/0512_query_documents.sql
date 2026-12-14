-- Keep one compact candidate document per issue or comment. This lets one GIN
-- lookup find both sources without concatenating arbitrarily long threads.
CREATE TABLE query_documents (
  is_comment boolean NOT NULL,
  source_id uuid NOT NULL,
  issue_id uuid NOT NULL,
  terms tsvector NOT NULL,
  PRIMARY KEY (is_comment, source_id)
);

INSERT INTO query_documents
  SELECT false, id, id, strip(query_document) FROM issues
  UNION ALL
  SELECT true, id, issue_id, strip(query_document) FROM issue_comments;

CREATE INDEX query_documents_terms ON query_documents USING gin(terms);
CREATE INDEX query_issues_created ON issues(project_id,created_at DESC NULLS LAST,id DESC)
  WHERE deleted_at IS NULL;
CREATE INDEX query_issue_title_prefix ON issues USING gin(to_tsvector('pg_catalog.simple',title))
  WHERE deleted_at IS NULL;

CREATE FUNCTION query_sync_document() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  comment_source boolean := TG_TABLE_NAME = 'issue_comments';
  issue uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM query_documents WHERE is_comment=comment_source AND source_id=OLD.id;
  ELSE
    IF comment_source THEN issue := NEW.issue_id;
    ELSE issue := NEW.id;
    END IF;
    INSERT INTO query_documents VALUES(comment_source,NEW.id,issue,strip(NEW.query_document))
      ON CONFLICT(is_comment,source_id) DO UPDATE SET issue_id=excluded.issue_id, terms=excluded.terms;
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER query_sync_issue AFTER INSERT OR UPDATE OF title,description OR DELETE ON issues
  FOR EACH ROW EXECUTE FUNCTION query_sync_document();
CREATE TRIGGER query_sync_comment AFTER INSERT OR UPDATE OF body,issue_id OR DELETE ON issue_comments
  FOR EACH ROW EXECUTE FUNCTION query_sync_document();

-- Quote each dictionary lexeme before adding tsquery operators. Punctuation
-- from the input is never interpreted as tsquery syntax.
CREATE FUNCTION query_title_prefix(input text) RETURNS tsquery
  LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT AS $$
  SELECT coalesce(string_agg(quote_literal(term) || ':*',' & '),'')::tsquery
  FROM unnest(tsvector_to_array(to_tsvector('pg_catalog.simple',input))) term
$$;
