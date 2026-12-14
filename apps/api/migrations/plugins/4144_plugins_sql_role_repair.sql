-- Define the function separately so databases that already applied 4147 also receive the repair.
-- The PL/pgSQL statements are resolved on invocation, after 4147 installs the pool catalog.
-- Gives an installation a ready role: the one it holds while that is still a clean pool role (its privileges granted
-- again if a restore lost them), otherwise a free one, after taking every privilege here from the role it gave up.
-- Safe to repeat. Concurrent calls queue on the lock and see each other's result, so a role has one owner.
CREATE OR REPLACE FUNCTION plugin_sql_ensure_role(installation uuid) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  target_schema text;
  held text;
  held_oid oid;
  claimed text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('plugin_sql_roles',4147));
  SELECT n.name,n.role_name INTO target_schema,held FROM plugin_sql_namespaces n WHERE n.installation_id=installation;
  IF target_schema IS NULL THEN RETURN NULL; END IF;
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_namespace WHERE nspname=target_schema) THEN
    RAISE invalid_schema_name;
  END IF;
  IF plugin_sql_role_ready(target_schema,held) THEN RETURN held; END IF;
  held_oid := (SELECT oid FROM pg_catalog.pg_roles WHERE rolname=held);
  IF held_oid IS NOT NULL AND plugin_sql_pool_role(held_oid) THEN
    PERFORM plugin_sql_grant(target_schema,held);
    RETURN held;
  END IF;
  IF held_oid IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I',target_schema,held);
    EXECUTE format('REVOKE ALL ON SCHEMA %I FROM %I',target_schema,held);
  END IF;
  UPDATE plugin_sql_namespaces SET role_name=NULL WHERE installation_id=installation AND role_name IS NOT NULL;
  SELECT name INTO claimed FROM plugin_sql_free_roles ORDER BY name LIMIT 1;
  IF claimed IS NULL THEN RETURN NULL; END IF;
  UPDATE plugin_sql_namespaces SET role_name=claimed WHERE installation_id=installation;
  PERFORM plugin_sql_grant(target_schema,claimed);
  RETURN claimed;
EXCEPTION WHEN invalid_schema_name THEN
  -- Also covers a schema that disappeared between the check and GRANT. Roll back this installation only.
  RAISE WARNING 'App SQL storage schema is missing for installation %',installation;
  RETURN NULL;
END $$;
