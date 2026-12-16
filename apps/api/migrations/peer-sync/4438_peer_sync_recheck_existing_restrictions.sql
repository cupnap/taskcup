-- Old passes also used remote-unavailable for items missing from a search page.
-- Verify those stable IDs on the next active turn before changing local access.
INSERT INTO peer_project_missing_issues(site_id,binding_id)
  SELECT b.site_id,b.id FROM peer_sync_bindings b JOIN peer_project_passes p ON p.site_id=b.site_id
  WHERE b.state='remote-unavailable' AND b.remote_id IS NOT NULL ON CONFLICT DO NOTHING;
UPDATE peer_project_passes p SET ready_at=least(ready_at,statement_timestamp())
  WHERE p.state='running' AND EXISTS(SELECT FROM peer_project_missing_issues m WHERE m.site_id=p.site_id);
