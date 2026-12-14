import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Controller, Get, Module } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import { ApiFilter } from '../src/core';
import { errorSchema } from '@taskcup/shared';
import {createTestServer, webSetupPayload} from './harness';

@Controller('faults')
class Faults {
  @Get('precondition') precondition() {
    throw Object.assign(new Error('internal middleware diagnostic'), {
      statusCode: 412,
    });
  }
  @Get() fail() {
    throw new Error('database diagnostic for server logs only');
  }
}
@Module({ controllers: [Faults], providers: [{provide: APP_FILTER, useClass: ApiFilter}] })
class FaultApp {}

test('unexpected failures return a generic error without internal diagnostics', async () => {
  const app = await NestFactory.create(FaultApp, { logger: false });
  try {
    await app.listen(0, '127.0.0.1');
    const base = (await app.getUrl()) + '/faults';
    const precondition = await fetch(base + '/precondition');
    assert.equal(precondition.status, 412);
    assert.deepEqual(await precondition.json(), {
      error: {
        code: 'REQUEST_REJECTED',
        message: 'Precondition Failed',
      },
    });
    const res = await fetch(base);
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), {
      error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
    });
  } finally {
    await app.close();
  }
});

test('unknown endpoints and malformed JSON use the standard client error envelope', async () => {
  const { base, close } = await createTestServer();
  try {
    const absent = await fetch(base + '/no-such-feature');
    assert.equal(absent.status, 404);
    assert.equal(
      errorSchema.parse(await absent.json()).error.code,
      'NOT_FOUND',
    );
    const malformed = await fetch(base + '/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"email":',
    });
    assert.equal(malformed.status, 400);
    assert.equal(
      errorSchema.parse(await malformed.json()).error.code,
      'INVALID_INPUT',
    );
  } finally {
    await close();
  }
});

test('setup rejects a NUL in a name before writing to PostgreSQL', async () => {
  const { base, db, close } = await createTestServer();
  try {
    const response = await fetch(base + '/auth/setup', {
      method: 'POST',
      headers: {
        origin: 'http://taskcup.test',
        'x-taskcup-request': '1',
        'content-type': 'application/json',
      },
      body: JSON.stringify(webSetupPayload({
        name: 'Мария\u0000Волкова',
        email: 'maria@example.test',
        password: 'Секрет для первого входа',
      })),
    });
    assert.equal(response.status, 400);
    assert.equal(
      errorSchema.parse(await response.json()).error.code,
      'INVALID_INPUT',
    );
    assert.equal((await db.pool.query('SELECT 1 FROM users')).rowCount, 0);
  } finally {
    await close();
  }
});

test('body parser reports size, charset and encoding errors in the API envelope', async (t) => {
  const { base, close } = await createTestServer();
  t.after(close);
  for (const [name, headers, body, status, code] of [
    [
      'size',
      {},
      JSON.stringify({ name: 'Я'.repeat(60000) }),
      413,
      'PAYLOAD_TOO_LARGE',
    ],
    [
      'charset',
      { 'content-type': 'application/json; charset=latin1' },
      '{}',
      415,
      'UNSUPPORTED_MEDIA_TYPE',
    ],
    [
      'gzip',
      { 'content-encoding': 'gzip' },
      'incomplete',
      400,
      'INVALID_INPUT',
    ],
    [
      'encoding',
      { 'content-encoding': 'unknown' },
      '{}',
      415,
      'UNSUPPORTED_MEDIA_TYPE',
    ],
  ] as const) {
    await t.test(name, async () => {
      const response = await fetch(base + '/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body,
      });
      assert.equal(response.status, status);
      assert.equal(errorSchema.parse(await response.json()).error.code, code);
    });
  }
});
