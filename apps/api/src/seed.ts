import { hash, argon2id } from 'argon2';
import { Pool } from 'pg';
import { initializeSiteLanguage } from './core/setup-language';
import { maintenanceTransaction } from './core/transaction-settings';
import { adminMutationLock } from './modules/users/account-state';

const people = [
  { email: 'admin@taskcup.test', name: 'Demo Administrator', admin: true },
  { email: 'maria@taskcup.test', name: 'Demo Product Lead', admin: false },
  { email: 'oleg@taskcup.test', name: 'Demo Operations Lead', admin: false },
  { email: 'vera@taskcup.test', name: 'Demo Viewer', admin: false },
] as const;

export async function seed(pool: Pool, initializeLanguage = false) {
  const adminPassword = process.env.DEMO_ADMIN_PASSWORD;
  const userPassword = process.env.DEMO_USER_PASSWORD;
  if (!adminPassword || !userPassword)
    throw Error(
      'Set DEMO_ADMIN_PASSWORD and DEMO_USER_PASSWORD for the demo dataset',
    );
  const passwords = await Promise.all(
    [adminPassword, userPassword].map((value) =>
      hash(value, { type: argon2id }),
    ),
  );
  await maintenanceTransaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [adminMutationLock]);
    // Keep the empty-directory check and account creation atomic with other writers.
    await client.query('LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE');
    const { rows: [directory] } = await client.query<{ people: number; demo: number }>(
      'SELECT count(*)::int AS people,count(*) FILTER (WHERE email=ANY($1))::int AS demo FROM users',
      [people.map(person => person.email)],
    );
    // A repeated run keeps existing demo data as it is.
    if (directory!.demo === people.length) return;
    if (directory!.people)
      throw Error('Demo data requires an empty user directory. Use a fresh local installation.');
    if (initializeLanguage) {
      const {rows: [schema]} = await client.query<{provisioning: boolean}>(
        "SELECT to_regprocedure('localization_provisioned_name(text,text)') IS NOT NULL AS provisioning",
      );
      if (schema!.provisioning) await initializeSiteLanguage(client, 'en');
    }
    const ids: string[] = [];
    for (const person of people) {
      const { rows: [user] } = await client.query<{ id: string }>(
        'INSERT INTO users(email,name,password_hash,sysadmin) VALUES ($1,$2,$3,$4) RETURNING id',
        [
          person.email,
          person.name,
          passwords[person.admin ? 0 : 1],
          person.admin,
        ],
      );
      ids.push(user!.id);
    }
    for (const [key, name, description, lead] of [
      [
        'MOB',
        'Mobile App',
        'An app for program participants',
        ids[1],
      ],
      ['OPS', 'Internal Services', 'Tools for the operations team', ids[2]],
    ]) {
      const created = await client.query<{ id: string }>(
        'INSERT INTO projects(key,name,description,lead_id) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id',
        [key, name, description, lead],
      );
      const project = created.rows[0];
      if (!project) continue;
      for (const [index, id] of ids.entries()) {
        await client.query(
          'INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,$3)',
          [
            project.id,
            id,
            index === 0 || id === lead
              ? 'admin'
              : index === 3
                ? 'viewer'
                : 'member',
          ],
        );
      }
    }
  });
  console.log(
    'Demo workspace ready: admin@taskcup.test, maria@taskcup.test, oleg@taskcup.test, vera@taskcup.test',
  );
}
if (require.main === module) {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const report = (error: unknown) => {
    console.error(
      'seed failed: ' + (error instanceof Error ? error.message : String(error)),
    );
    process.exitCode = 1;
  };
  pool.on('error', report);
  void seed(pool, true)
    .finally(() => pool.end())
    .catch(report);
}
