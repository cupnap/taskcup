ALTER TABLE projects
  ADD COLUMN timeline_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN timeline_child_scheduling text NOT NULL DEFAULT 'dates'
    CHECK (timeline_child_scheduling IN ('off','dates','sprints')),
  ADD COLUMN timeline_settings_version integer NOT NULL DEFAULT 0;
