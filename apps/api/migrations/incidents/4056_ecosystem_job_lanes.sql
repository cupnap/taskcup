CREATE TABLE ecosystem_job_turns (
  lane text NOT NULL,
  owner_id uuid NOT NULL REFERENCES ecosystem_job_owners(project_id) ON DELETE CASCADE,
  served_at timestamptz NOT NULL DEFAULT '-infinity',
  PRIMARY KEY (lane, owner_id)
);

CREATE INDEX ecosystem_job_turns_order ON ecosystem_job_turns(lane, served_at, owner_id);

CREATE FUNCTION ecosystem_job_lane(kind text) RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE RETURN
  CASE WHEN split_part(kind,'.',1) = 'incidents'
    THEN 'incidents.' || split_part(split_part(kind,'.',2),'-',1)
    ELSE split_part(kind,'.',1)
  END;

INSERT INTO ecosystem_job_turns(lane,owner_id,served_at)
SELECT DISTINCT ecosystem_job_lane(job.kind),job.project_id,owner.dispatched_at
FROM ecosystem_jobs job JOIN ecosystem_job_owners owner ON owner.project_id=job.project_id
WHERE job.finished_at IS NULL;
