ALTER TABLE import_jobs ADD COLUMN remote_checkpoint jsonb;

CREATE TABLE import_remote_responses (
  job_id uuid NOT NULL REFERENCES import_jobs(id) ON DELETE CASCADE,
  request_key text NOT NULL,
  page integer NOT NULL,
  PRIMARY KEY (job_id,request_key)
);
CREATE INDEX import_remote_responses_page ON import_remote_responses(job_id,page);

CREATE FUNCTION remove_import_remote_response() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM integration_secrets WHERE namespace='import-remote-response'
    AND reference=OLD.job_id::text||':'||OLD.request_key;
  RETURN OLD;
END;
$$;
CREATE TRIGGER import_remote_response_deleted AFTER DELETE ON import_remote_responses
  FOR EACH ROW EXECUTE FUNCTION remove_import_remote_response();

CREATE TABLE import_remote_visited (
  job_id uuid NOT NULL REFERENCES import_jobs(id) ON DELETE CASCADE,
  source_id text NOT NULL,
  page integer NOT NULL,
  PRIMARY KEY (job_id,source_id)
);
