CREATE TABLE plugin_archive_limits (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  revision integer NOT NULL DEFAULT 1,
  archive_bytes integer NOT NULL DEFAULT 8388608 CHECK (archive_bytes BETWEEN 65536 AND 16777216),
  staged_per_owner integer NOT NULL DEFAULT 12 CHECK (staged_per_owner BETWEEN 1 AND 100)
);
INSERT INTO plugin_archive_limits DEFAULT VALUES;
