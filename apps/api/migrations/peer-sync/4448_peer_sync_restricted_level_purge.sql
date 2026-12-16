-- A project purge deletes its levels before the transfer rows that point at them. Only that
-- cascade removes a system-managed level, and a transfer recreates its level when it is missing.
ALTER TABLE peer_project_passes
  DROP CONSTRAINT peer_project_passes_restricted_level_id_fkey,
  ADD CONSTRAINT peer_project_passes_restricted_level_id_fkey
    FOREIGN KEY (restricted_level_id) REFERENCES permission_levels ON DELETE SET NULL;
