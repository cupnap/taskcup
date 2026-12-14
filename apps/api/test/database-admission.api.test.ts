import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Controller, Get, Inject, Module, Param } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ApplicationModule } from '../src/bootstrap';
import { Database, Public } from '../src/core';
import { createTestServer } from './harness';

@Controller('admission-probe')
class Hold {
  constructor(@Inject(Database) private readonly db: Database) {}
  @Public() @Get(':ms')
  async hold(@Param('ms') ms: string) {
    await this.db.transaction((tx) => tx.client.query('SELECT pg_sleep($1)', [Number(ms) / 1000]));
    return {held: true};
  }
}
@Module({ imports: [ApplicationModule], controllers: [Hold] })
class AdmissionApp {}

async function makeApp() {
  const app = await NestFactory.create(AdmissionApp, { logger: ['error'] });
  app.setGlobalPrefix('api');
  return app;
}

function useEnv(t: TestContext, values: Record<string, string>) {
  for (const [name, value] of Object.entries(values)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
}

test('requests wait for a pooled connection until their own deadline instead of failing early', async (t) => {
  useEnv(t, { DATABASE_POOL_SIZE: '2' });
  const { base, close } = await createTestServer(makeApp);
  t.after(close);
  const started = performance.now();
  // The last pair waits about 3.2 s for a connection: longer than any fixed pool wait, well inside the 10 s request limit.
  const statuses = await Promise.all(
    Array.from({ length: 5 }, () => fetch(base + '/admission-probe/1600').then((response) => response.status)),
  );
  assert.deepEqual(statuses, [200, 200, 200, 200, 200]);
  assert.ok(performance.now() - started >= 4700, 'two connections serve five requests in three rounds');
});

test('a request still waiting for a connection at its deadline gets 503', async (t) => {
  useEnv(t, { DATABASE_POOL_SIZE: '1', DATABASE_TRANSACTION_TIMEOUT_MS: '1500' });
  const { base, close } = await createTestServer(makeApp);
  t.after(close);
  const statuses = await Promise.all(
    Array.from({ length: 3 }, () => fetch(base + '/admission-probe/1000').then((response) => response.status)),
  );
  assert.deepEqual([...statuses].sort(), [200, 503, 503]);
});
