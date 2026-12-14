CREATE INDEX observability_export_credential ON observability_exports(credential_id) WHERE credential_id IS NOT NULL;
