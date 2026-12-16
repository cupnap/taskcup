-- Optional estimate from the initial preview, independent of subsequent rescans.
ALTER TABLE peer_project_passes ADD COLUMN snapshot_total integer;
