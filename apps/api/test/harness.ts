import { randomBytes, randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import { createApp } from '../src/bootstrap';
import { isolateBackfillReadiness } from '../src/core/backfill-readiness';
import { Database } from '../src/core';
import { settleBackfills } from '../src/core/backfills';
import { initializeSiteLanguage } from '../src/core/setup-language';
import { maintenanceTransaction } from '../src/core/transaction-settings';
import { migrate } from '../src/migrate';
import { cloneTestDatabase, databaseUrl, type TestDataset } from './database-templates';

export type { TestDataset } from './database-templates';

export const testSetupCode = randomBytes(32).toString('hex');
export const webSetupPayload = (account: object) => ({language: 'ru', ...account, setupCode: testSetupCode});

export type TestServerOptions = {installation?: 'ru' | 'unconfigured'};

export const createUnconfiguredTestServer = () =>
  createTestServer(undefined, undefined, undefined, undefined, undefined, {installation: 'unconfigured'});

export function configureSeedPasswords(t: TestContext) {
  for (const key of ['DEMO_ADMIN_PASSWORD', 'DEMO_USER_PASSWORD']) {
    const previous = process.env[key];
    process.env[key] = randomUUID();
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

// Each suite uses a fresh database, even when several test processes or worktrees run at once.
export async function createTestServer(makeApp = createApp, dataset?: TestDataset, legacyBefore?: string,
  prepareLegacy?: (pool: Pool) => Promise<void>,
  migrationRoots?: {legacy?: string; current?: string},
  {installation = 'ru'}: TestServerOptions = {},
) {
  const readiness = isolateBackfillReadiness();
  const original = process.env.DATABASE_URL;
  if (!original || !new URL(original).pathname.endsWith('_test'))
    throw new Error('A dedicated *_test database is required');
  const name = 'taskcup_case_' + randomUUID().replaceAll('-', '');
  const url = databaseUrl(original, name);
  const admin = new Pool({ connectionString: original });
  const previousOrigin = process.env.APP_ORIGIN;
  const previousSetupCode = process.env.TASKCUP_SETUP_CODE;
  let app: Awaited<ReturnType<typeof makeApp>> | undefined;
  let stopping: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  function stopApp() {
    return stopping ??= app?.close() ?? Promise.resolve();
  }
  function close() {
    return closing ??= cleanup();
  }
  async function cleanup() {
    try {
      await stopApp();
    } finally {
      process.env.DATABASE_URL = original;
      if (previousOrigin === undefined) delete process.env.APP_ORIGIN;
      else process.env.APP_ORIGIN = previousOrigin;
      if (previousSetupCode === undefined) delete process.env.TASKCUP_SETUP_CODE;
      else process.env.TASKCUP_SETUP_CODE = previousSetupCode;
      try {
        await admin.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)');
      } finally {
        await admin.end();
      }
    }
  }
  try {
    if (legacyBefore || prepareLegacy) {
      await admin.query('CREATE DATABASE ' + name);
      const legacy = new Pool({connectionString: url});
      try {
        await migrate(legacy, legacyBefore, {root: migrationRoots?.legacy});
        await prepareLegacy?.(legacy);
      } finally {
        await legacy.end();
      }
    } else {
      await cloneTestDatabase(admin, original, name, dataset);
      if (installation === 'ru') await provisionRussianInstallation(url);
    }
    process.env.DATABASE_URL = url;
    process.env.APP_ORIGIN = 'http://taskcup.test';
    process.env.TASKCUP_SETUP_CODE = testSetupCode;
    app = await makeApp();
    const db = app.get(Database);
    // Match production startup: migrations run before the API listens.
    const migrations = new Pool({connectionString: url});
    try {
      await migrate(migrations, undefined, {root: migrationRoots?.current});
    } finally {
      await migrations.end();
    }
    await app.listen(0, '127.0.0.1');
    // A perf dataset measures the filled and ready state unless it asks for the pending one. A fresh
    // database has nothing to fill, and a test that pauses or drives the backfills observes them itself.
    if (dataset && !dataset.pendingBackfills) await settleBackfills(db.pool);
    return { app, db, base: (await app.getUrl()) + '/api', close, stopApp, readiness };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Test app startup and cleanup failed');
    }
    throw error;
  }
}

async function provisionRussianInstallation(url: string) {
  const pool = new Pool({connectionString: url});
  try {
    await maintenanceTransaction(pool, async client => {
      // Start at the initial settings revision with the fixture's installation language.
      await client.query("UPDATE admin_site_settings SET language_preference='ru' WHERE singleton");
      await initializeSiteLanguage(client, 'ru');
    });
  } finally {
    await pool.end();
  }
}
