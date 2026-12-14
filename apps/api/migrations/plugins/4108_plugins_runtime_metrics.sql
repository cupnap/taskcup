CREATE TABLE plugin_runtime_hourly (
  installation_id uuid NOT NULL REFERENCES plugin_installations ON DELETE CASCADE,
  hour timestamptz NOT NULL,
  state text NOT NULL,
  jobs integer NOT NULL,
  attempts integer NOT NULL,
  PRIMARY KEY (installation_id,hour,state)
);
CREATE INDEX plugin_runtime_metrics_expiry ON plugin_runtime_hourly (hour);

CREATE FUNCTION plugin_count_runtime_result() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO plugin_runtime_hourly(installation_id,hour,state,jobs,attempts)
  VALUES(NEW.installation_id,date_bin(interval '1 hour',NEW.finished_at,timestamptz '2000-01-01 UTC'),NEW.state,1,NEW.attempts)
  ON CONFLICT(installation_id,hour,state) DO UPDATE SET
    jobs=plugin_runtime_hourly.jobs+1,attempts=plugin_runtime_hourly.attempts+NEW.attempts;
  RETURN NULL;
END;
$$;

CREATE TRIGGER plugin_runtime_metrics AFTER UPDATE OF state ON plugin_runtime_jobs
  FOR EACH ROW WHEN (OLD.state <> NEW.state AND NEW.state IN ('done','failed','cancelled'))
  EXECUTE FUNCTION plugin_count_runtime_result();
