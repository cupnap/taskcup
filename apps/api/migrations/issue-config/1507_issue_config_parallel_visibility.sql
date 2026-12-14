-- The visibility filter calls these read-only SQL functions. Their default PARALLEL UNSAFE
-- label kept every issue scan in a single process, so a 200,000 issue project ran on one core.
ALTER FUNCTION assigned_service_account_in_project(uuid,uuid) PARALLEL SAFE;
ALTER FUNCTION service_account_in_project(uuid,uuid) PARALLEL SAFE;
ALTER FUNCTION permission_subjects(uuid,uuid,boolean) PARALLEL SAFE;
