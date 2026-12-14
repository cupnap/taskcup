-- 3551 redefined this visibility helper with nested groups and dropped the
-- parallel marking from 1507; every issue scan calls it through permission rules.
ALTER FUNCTION assigned_service_account_in_project(uuid,uuid) PARALLEL SAFE;
