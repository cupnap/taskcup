ALTER TABLE plugin_sql_namespaces ADD COLUMN role_name text UNIQUE;

-- docker/plugin-sql-roles.sh creates the pool. A pool role can do nothing beyond being switched to by the application
-- and belongs to no other role.
CREATE FUNCTION plugin_sql_pool_role(candidate oid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT FROM pg_catalog.pg_roles r WHERE r.oid=candidate AND r.rolname ~ '^trk_plugin_sql_[0-9]{4}$'
    AND NOT (r.rolcanlogin OR r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls)
    AND pg_catalog.pg_has_role(current_user,r.oid,'SET')
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid))
$$;

-- A role is free only while it holds no privilege in this database or on shared objects.
CREATE VIEW plugin_sql_free_roles AS
SELECT r.rolname::text AS name FROM pg_catalog.pg_roles r
WHERE r.rolname ~ '^trk_plugin_sql_[0-9]{4}$' AND plugin_sql_pool_role(r.oid)
  AND NOT EXISTS (SELECT FROM pg_catalog.pg_shdepend d WHERE d.refclassid='pg_catalog.pg_authid'::regclass AND d.refobjid=r.oid
    AND d.dbid IN (0,(SELECT oid FROM pg_catalog.pg_database WHERE datname=pg_catalog.current_database())))
  AND NOT EXISTS (SELECT FROM plugin_sql_namespaces n WHERE n.role_name=r.rolname);

-- A role serves an installation only while it is a pool role that may use the schema and every table in it
-- (or the one table asked for). A restore without privileges or onto a server without the role fails this check.
CREATE FUNCTION plugin_sql_role_ready(target_schema text,target_role text,target_table text DEFAULT NULL) RETURNS boolean
LANGUAGE plpgsql STABLE AS $$
DECLARE
  role_oid oid := (SELECT oid FROM pg_catalog.pg_roles WHERE rolname=target_role);
  schema_oid oid := (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname=target_schema);
BEGIN
  IF role_oid IS NULL OR schema_oid IS NULL OR NOT plugin_sql_pool_role(role_oid)
    OR NOT pg_catalog.has_schema_privilege(role_oid,schema_oid,'USAGE') THEN RETURN false; END IF;
  IF target_table IS NOT NULL THEN
    RETURN NOT EXISTS (SELECT FROM pg_catalog.pg_class c WHERE c.relname=target_table AND c.relnamespace=schema_oid
      AND NOT (pg_catalog.has_table_privilege(role_oid,c.oid,'SELECT') AND pg_catalog.has_table_privilege(role_oid,c.oid,'INSERT')
        AND pg_catalog.has_table_privilege(role_oid,c.oid,'UPDATE') AND pg_catalog.has_table_privilege(role_oid,c.oid,'DELETE')));
  END IF;
  RETURN NOT EXISTS (SELECT FROM pg_catalog.pg_class c WHERE c.relnamespace=schema_oid AND c.relkind='r'
    AND NOT (pg_catalog.has_table_privilege(role_oid,c.oid,'SELECT') AND pg_catalog.has_table_privilege(role_oid,c.oid,'INSERT')
      AND pg_catalog.has_table_privilege(role_oid,c.oid,'UPDATE') AND pg_catalog.has_table_privilege(role_oid,c.oid,'DELETE')));
END $$;

-- The only privileges a pool role gets: its schema and the rows of the tables in it.
CREATE FUNCTION plugin_sql_grant(target_schema text,target_role text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I',target_schema,target_role);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA %I TO %I',target_schema,target_role);
END $$;

-- Gives every installation a ready role and returns how many still wait for one. The application runs it at startup,
-- docker/plugin-sql-roles.sh after creating the pool.
CREATE FUNCTION plugin_sql_assign_roles() RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  target uuid;
BEGIN
  FOR target IN SELECT installation_id FROM plugin_sql_namespaces ORDER BY installation_id LOOP
    PERFORM plugin_sql_ensure_role(target);
  END LOOP;
  RETURN (SELECT count(*) FROM plugin_sql_namespaces WHERE NOT plugin_sql_role_ready(name,role_name));
END $$;

SELECT plugin_sql_assign_roles();
