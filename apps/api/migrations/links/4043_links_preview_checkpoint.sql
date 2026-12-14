-- A paused preview resumes at its next request after the budget window rolls over.
ALTER TABLE link_preview_jobs ADD COLUMN checkpoint jsonb;

-- Earlier results do not record public hops on listed ports. Refresh those
-- results on demand so every served result can be revoked when its port is removed.
ALTER TABLE link_previews ADD COLUMN route_tracked boolean NOT NULL DEFAULT false;
