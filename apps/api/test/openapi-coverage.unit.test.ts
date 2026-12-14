import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Body, Controller, Get, HttpCode, Module, Post, Query } from '@nestjs/common';
import { DiscoveryModule, NestFactory } from '@nestjs/core';
import { z } from 'zod';
import { ApiBody, ApiQuery, ApiResponse } from '../src/core/api-schema';
import { Require } from '../src/core/routes';
import { undocumentedOperations } from '../src/modules/openapi/coverage';
import { buildApplication } from '../src/bootstrap';

// Legacy routes published before response models were required; the list may only shrink.
const legacyUndocumented: readonly string[] = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'openapi-legacy-response-exceptions.json'), 'utf8'),
);

@Controller('reports')
class Reports {
  @Require('account.self') @Get() list() {
    return [];
  }
  @Require('account.self') @ApiResponse(z.object({id:z.string()})) @Post() create(@Body() body: unknown) {
    return body;
  }
  @Require('account.self') @ApiResponse(z.array(z.string())) @Get('search') search(@Query() query: unknown) {
    return query;
  }
  @Require('account.self') @HttpCode(204) @Post('ping') ping(@ApiBody(z.object({at:z.string()})) body: unknown) {
    return body;
  }
  @Require('account.self') @ApiResponse(z.array(z.string())) @Get('filtered') filtered(@ApiQuery(z.object({q:z.string()})) query: unknown) {
    return query;
  }
}
@Module({imports:[DiscoveryModule], controllers:[Reports]})
class Fixture {}

test('a route without a response model, body or query schema is reported by operation', async () => {
  const app = await NestFactory.createApplicationContext(Fixture, {logger:false});
  try {
    assert.deepEqual(undocumentedOperations(app), ['Reports.create body', 'Reports.list response', 'Reports.search query']);
  } finally {
    await app.close();
  }
});

test('every application route outside the legacy response exception list documents its response and inputs', async () => {
  const app = await buildApplication();
  try {
    const found = undocumentedOperations(app);
    assert.deepEqual(found.filter(entry => !legacyUndocumented.includes(entry)), []);
    assert.deepEqual(legacyUndocumented.filter(entry => !found.includes(entry)), [],
      'documented legacy routes must leave the frozen list');
  } finally {
    await app.close();
  }
});
