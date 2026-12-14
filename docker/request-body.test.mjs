import assert from 'node:assert/strict';
import test from 'node:test';
import { ESLint } from 'eslint';

const lint = new ESLint({
  ruleFilter: ({ruleId}) => ruleId === 'taskcup/request-body',
  overrideConfig: {languageOptions: {parserOptions: {project: false}}},
});

async function diagnostics(source, filePath = 'apps/api/src/bootstrap.ts') {
  const [result] = await lint.lintText(source, {filePath});
  return result.messages.map(message => message.messageId ?? message.message);
}

test('body parser lint rejects the pre-guard plugin precomputation parser', async () => {
  const registration = String.raw`
    app.useBodyParser('json', {
      limit: pluginQueryBodyBytes,
      type: request => request.method==='PUT' && Boolean((request as Request).is('application/json')) &&
        /^\/api\/plugins\/query-functions\/[^/]+\/precomputation\/?$/i.test((request as Request).path),
    });`;
  assert.deepEqual(await diagnostics(registration), ['registration']);
});

test('body parser lint requires explicit parser configuration for new Nest servers', async () => {
  assert.deepEqual(await diagnostics('NestFactory.create(ApplicationModule, {abortOnError: false});'), ['defaults']);
  assert.deepEqual(await diagnostics('NestFactory.create(ApplicationModule, {bodyParser: false, ...options});'), ['defaults']);
  assert.deepEqual(await diagnostics('NestFactory.create(ApplicationModule, {bodyParser: false});'), []);
});

test('body parser lint blocks direct Express and body-parser registration in route modules', async () => {
  const path = 'apps/api/src/modules/dashboard/index.ts';
  assert.deepEqual(await diagnostics(`import express from 'express'; app.use(express.json({limit: '24mb'}));`, path), ['import']);
  assert.deepEqual(await diagnostics(`import {json as parser} from 'express';`, path), ['import']);
  assert.deepEqual(await diagnostics(`const parser = require('body-parser');`, path), ['import']);
  assert.deepEqual(await diagnostics(`import type {Request} from 'express';`, path), []);
});
