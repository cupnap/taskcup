import { Pool, type PoolClient } from 'pg';
import { databaseTransport } from './database-transport';
import { migrationFiles } from './migration-files';
import { assertImageAdmitted, compatibleImages } from './release-compatibility';

async function present(client:PoolClient, table:string) {
  const {rows:[row]} = await client.query<{present:boolean}>('SELECT to_regclass($1) IS NOT NULL AS present',[table]);
  return !!row?.present;
}

export async function admittedImages(client:PoolClient) {
  if (!(await present(client,'taskcup_compatible_images'))) return null;
  return (await client.query<{family:string}>('SELECT family FROM taskcup_compatible_images')).rows.map(row=>row.family);
}

export async function recordCompatibleImages(client:PoolClient, applied:ReadonlySet<string>) {
  if (!(await present(client,'taskcup_compatible_images'))) return;
  await client.query(`WITH removed AS (
    DELETE FROM taskcup_compatible_images WHERE NOT (family=ANY($1::text[]))
  )
  INSERT INTO taskcup_compatible_images(family) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING`, [compatibleImages(applied)]);
}

// Refuse to start before any module touches a schema that a newer release
// migrated behind a maintenance boundary.
export async function assertDatabaseAdmitsImage() {
  const pool = new Pool({...databaseTransport,connectionString:process.env.DATABASE_URL,max:1,application_name:'taskcup-admission'});
  pool.on('error',() => undefined);
  try {
    const client = await pool.connect();
    client.on('error', () => undefined);
    try {
      if (!(await present(client,'taskcup_migrations'))) return;
      const applied = new Set((await client.query<{name:string}>('SELECT name FROM taskcup_migrations')).rows.map(row=>row.name));
      const known = new Set((await migrationFiles()).map(({file})=>file));
      assertImageAdmitted({known,applied,admitted:await admittedImages(client)});
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}
