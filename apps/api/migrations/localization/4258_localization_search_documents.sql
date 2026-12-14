CREATE TABLE query_index_language (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  active text NOT NULL DEFAULT 'russian',
  requested text NOT NULL DEFAULT 'russian',
  source smallint NOT NULL DEFAULT 0 CHECK (source IN (0,1,2)),
  cursor uuid
);
INSERT INTO query_index_language DEFAULT VALUES;

CREATE TABLE query_regional_documents (
  configuration text NOT NULL,
  source smallint NOT NULL CHECK (source IN (0,1,2)),
  source_id uuid NOT NULL,
  issue_id uuid NOT NULL,
  terms tsvector NOT NULL,
  PRIMARY KEY (configuration,source,source_id)
);
CREATE INDEX query_regional_document_terms ON query_regional_documents USING gin(terms);
CREATE INDEX query_regional_document_source ON query_regional_documents(source,source_id,configuration);

CREATE FUNCTION query_weighted_document(configuration text, heading text, body text) RETURNS tsvector
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT setweight(to_tsvector(('pg_catalog.'||configuration)::regconfig,coalesce(heading,'')),'A') ||
         setweight(to_tsvector(('pg_catalog.'||configuration)::regconfig,coalesce(body,'')),'B')
$$;

CREATE FUNCTION query_sync_regional_document() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  selected query_index_language;
  config text;
  kind smallint := CASE WHEN TG_TABLE_NAME='issues' THEN 0 ELSE 1 END;
BEGIN
  IF TG_OP='TRUNCATE' THEN
    DELETE FROM query_regional_documents WHERE source=kind OR (kind=0 AND source=2);
    RETURN NULL;
  END IF;
  IF TG_OP='DELETE' THEN
    DELETE FROM query_regional_documents WHERE source_id=OLD.id AND (source=kind OR (kind=0 AND source=2));
    RETURN NULL;
  END IF;
  SELECT * INTO selected FROM query_index_language WHERE singleton FOR KEY SHARE;
  FOR config IN SELECT DISTINCT chosen FROM unnest(ARRAY[selected.active,selected.requested]) chosen WHERE chosen<>'russian'
  LOOP
    IF kind=0 THEN
      INSERT INTO query_regional_documents VALUES
        (config,0,NEW.id,NEW.id,query_weighted_document(config,NEW.title,NEW.description)),
        (config,2,NEW.id,NEW.id,to_tsvector(('pg_catalog.'||config)::regconfig,coalesce(NEW.environment,'')))
      ON CONFLICT(configuration,source,source_id) DO UPDATE SET terms=excluded.terms
        WHERE query_regional_documents.terms IS DISTINCT FROM excluded.terms;
    ELSE
      INSERT INTO query_regional_documents VALUES
        (config,1,NEW.id,NEW.issue_id,to_tsvector(('pg_catalog.'||config)::regconfig,NEW.body))
      ON CONFLICT(configuration,source,source_id) DO UPDATE SET terms=excluded.terms,issue_id=excluded.issue_id
        WHERE (query_regional_documents.terms,query_regional_documents.issue_id)
          IS DISTINCT FROM (excluded.terms,excluded.issue_id);
    END IF;
  END LOOP;
  RETURN NULL;
END
$$;

CREATE TRIGGER query_regional_issue AFTER INSERT OR UPDATE OF title,description,environment OR DELETE ON issues
FOR EACH ROW EXECUTE FUNCTION query_sync_regional_document();
CREATE TRIGGER query_regional_comment AFTER INSERT OR UPDATE OF body,issue_id OR DELETE ON issue_comments
FOR EACH ROW EXECUTE FUNCTION query_sync_regional_document();
CREATE TRIGGER query_regional_issue_truncate AFTER TRUNCATE ON issues
FOR EACH STATEMENT EXECUTE FUNCTION query_sync_regional_document();
CREATE TRIGGER query_regional_comment_truncate AFTER TRUNCATE ON issue_comments
FOR EACH STATEMENT EXECUTE FUNCTION query_sync_regional_document();
