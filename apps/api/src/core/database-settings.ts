import {DatabaseError,type ClientBase} from 'pg';

const settings = [
  {name:'idle_in_transaction_session_timeout',value:'60s',since:'0091_core_database_transaction_timeouts.sql'},
  {name:'transaction_timeout',value:'60s',since:'0091_core_database_transaction_timeouts.sql'},
  {name:'jit',value:'off',since:'0811_core_disable_jit.sql'},
];

// pg_dump omits settings stored on the database itself, so a restored copy comes back
// with JIT compilation that takes longer than the request limit. Operator overrides stay.
export async function restoreDatabaseSettings(client: ClientBase, applied: ReadonlySet<string>) {
  const applicable = settings.filter(({since}) => applied.has(since));
  if (!applicable.length) return;
  const {rows} = await client.query<{command:string}>(`
    SELECT format('ALTER DATABASE %I SET %I = %L;', d.datname, desired.name, desired.value) AS command
    FROM pg_database d CROSS JOIN unnest($1::text[],$2::text[]) AS desired(name,value)
    WHERE d.datname=current_database() AND NOT EXISTS (
      SELECT FROM pg_db_role_setting stored CROSS JOIN unnest(stored.setconfig) AS setting
      WHERE stored.setrole=0 AND stored.setdatabase=d.oid AND split_part(setting,'=',1)=desired.name
    )`,[applicable.map(({name})=>name),applicable.map(({value})=>value)]);
  const denied:string[] = [];
  for (const {command} of rows) {
    try {
      await client.query(command);
    } catch (error) {
      if (!(error instanceof DatabaseError) || error.code !== '42501') throw error;
      denied.push(command);
    }
  }
  if (denied.length)
    console.warn('Warning: database settings could not be restored. Run these commands as the database owner:\n' + denied.join('\n'));
}
