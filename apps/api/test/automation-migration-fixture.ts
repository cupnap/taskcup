import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {Pool} from 'pg';
import {isolateBackfillReadiness} from '../src/core/backfill-readiness';
import '../src/generated/features';
import {migrate} from '../src/migrate';

async function withSeedBefore(version:string,work:(pool:Pool,seed:()=>Promise<unknown>)=>Promise<void>) {
  isolateBackfillReadiness();
  const url = new URL(process.env.DATABASE_URL!);
  assert.ok(url.pathname.endsWith('_test'));
  const admin = new Pool({connectionString: url.toString()});
  const name = 'taskcup_case_' + randomUUID().replaceAll('-', '');
  url.pathname = '/' + name;
  const pool = new Pool({connectionString: url.toString()});
  try {
    await admin.query('CREATE DATABASE ' + name);
    await migrate(pool,version);
    const seed = () => promisify(execFile)('pnpm', ['run', 'seed'], {
      cwd: join(__dirname, '..'), timeout: 15_000,
      env: {...process.env, DATABASE_URL: url.toString(), DEMO_ADMIN_PASSWORD: 'test-admin-password',
        DEMO_USER_PASSWORD: 'test-user-password'},
    });
    await seed();
    await work(pool,seed);
  } finally {
    await pool.end();
    await admin.query('DROP DATABASE IF EXISTS ' + name);
    await admin.end();
  }
}

export {withSeedBefore};
