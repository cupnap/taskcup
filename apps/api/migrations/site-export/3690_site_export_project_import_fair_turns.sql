CREATE SEQUENCE site_export_project_lane_dispatch;
ALTER TABLE site_export_project_lanes ADD COLUMN last_dispatch bigint NOT NULL DEFAULT 0;
