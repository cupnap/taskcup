#!/bin/sh
# Creates the pool of database roles that isolate plugin SQL storage. Run it as a PostgreSQL administrator:
# the application role never needs CREATEROLE. Safe to repeat; a larger PLUGIN_SQL_ROLES extends the pool.
# Run it again after restoring a dump: it creates the roles the server lacks and grants each installation's role
# its privileges, which pg_restore --no-acl, pg_dump -x or a server without the roles leave out.
# PGHOST, PGPORT, PGUSER, PGPASSWORD and PGDATABASE select the server. PLUGIN_SQL_APP_ROLE is required.
set -eu
case "${PLUGIN_SQL_APP_ROLE:-}" in
  '')
    echo 'Set PLUGIN_SQL_APP_ROLE to the PostgreSQL role used by the API.' >&2
    exit 2
    ;;
  trk_plugin_sql_[0-9][0-9][0-9][0-9])
    echo 'PLUGIN_SQL_APP_ROLE must be the API role. The supplied role belongs to the plugin SQL pool.' >&2
    exit 2
    ;;
esac
export PGHOST="${PGHOST:-/var/run/postgresql}"
export PGUSER="${PGUSER:-$POSTGRES_USER}"
export PGDATABASE="${PGDATABASE:-$POSTGRES_DB}"
psql -X -qAt -v ON_ERROR_STOP=1 -v count="${PLUGIN_SQL_ROLES:-32}" -v app="$PLUGIN_SQL_APP_ROLE" <<'SQL'
SELECT format('%I', :'app')::regrole::oid AS app_oid \gset
SELECT format('CREATE ROLE %I NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', name)
FROM (SELECT 'trk_plugin_sql_'||lpad(n::text,4,'0') AS name FROM generate_series(1,least(:'count'::integer,9999)) n) pool
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname=name) ORDER BY name
\gexec
SELECT format('GRANT %I TO %I WITH ADMIN FALSE, INHERIT FALSE, SET TRUE', r.rolname, :'app')
FROM pg_roles r WHERE r.rolname ~ '^trk_plugin_sql_[0-9]{4}$' AND NOT EXISTS (
  SELECT FROM pg_auth_members m WHERE m.roleid=r.oid AND m.member=:'app_oid'::oid AND m.set_option) ORDER BY r.rolname
\gexec
-- Every role reaches temporary tables and large objects through PUBLIC; keep them for the application only.
SELECT statement FROM (
  SELECT 1 AS step,format('GRANT TEMPORARY ON DATABASE %I TO %I', current_database(), :'app') AS statement
  UNION ALL SELECT 2,format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database())
  UNION ALL SELECT 3,format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', p.oid::regprocedure) FROM pg_proc p
    WHERE p.pronamespace='pg_catalog'::regnamespace AND (p.proname LIKE 'lo\_%' OR p.proname IN ('loread','lowrite'))
  UNION ALL SELECT 4,format('GRANT EXECUTE ON FUNCTION %s TO %I', p.oid::regprocedure, :'app') FROM pg_proc p
    WHERE p.pronamespace='pg_catalog'::regnamespace AND (p.proname LIKE 'lo\_%' OR p.proname IN ('loread','lowrite'))
) restrictions ORDER BY step,statement
\gexec
SELECT to_regprocedure('plugin_sql_assign_roles()') IS NOT NULL AS migrated \gset
\if :migrated
SELECT plugin_sql_assign_roles() AS waiting \gset
SELECT format('Plugin SQL roles: %s free, %s assigned, %s installations waiting for a role',
  (SELECT count(*) FROM plugin_sql_free_roles),
  (SELECT count(*) FROM plugin_sql_namespaces WHERE plugin_sql_role_ready(name,role_name)), :'waiting');
\endif
SQL
