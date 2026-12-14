CREATE INDEX CONCURRENTLY IF NOT EXISTS plugin_installations_previous_archive ON plugin_installations (previous_archive_id) WHERE previous_archive_id IS NOT NULL;
