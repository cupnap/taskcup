CREATE TABLE vcs_smart_time_commits (
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  sha text NOT NULL CHECK (sha ~ '^([a-f0-9]{40}|[a-f0-9]{64})$'),
  command_slots integer[] NOT NULL,
  PRIMARY KEY(issue_id,sha)
);

-- Old time commands used repository-scoped slots. Look them up by hash when a
-- retained commit is replayed through a different repository.
CREATE INDEX vcs_smart_actions_replay ON vcs_smart_actions(sha,command_index,repository_id);
