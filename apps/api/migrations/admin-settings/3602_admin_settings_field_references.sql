-- The optimizer verifies explicit field references without scanning every
-- saved filter, board, or dashboard for each candidate field.
CREATE INDEX admin_settings_saved_field_queries ON query_saved_filters USING gin (lower(q) gin_trgm_ops);
CREATE INDEX admin_settings_saved_field_columns ON query_saved_filters USING gin (columns);
CREATE INDEX admin_settings_board_field_queries ON boards USING gin (lower(quick_filters::text) gin_trgm_ops);
CREATE INDEX admin_settings_dashboard_field_queries ON dashboards USING gin (lower(widgets::text) gin_trgm_ops);
