import assert from 'node:assert/strict';
import { describe, it, test } from 'node:test';
import { ESLint, RuleTester } from 'eslint';
import tseslint from 'typescript-eslint';
import { outboundClient } from './outbound-client.mjs';

RuleTester.describe = describe;
RuleTester.it = it;
const tester = new RuleTester({ languageOptions: { parser: tseslint.parser } });
tester.run('outbound-client', outboundClient, {
  valid: [
    "import { randomUUID } from 'node:crypto'",
    "import('node:crypto')",
    "require('node:crypto')",
    "import { isIP, BlockList } from 'node:net'",
    "import type { Socket } from 'node:net'",
    "import { STATUS_CODES } from 'node:http'",
    "Reflect.get(config, 'fetch')",
  ],
  invalid: [
    "import(`node:https`)",
    "import(name)",
    "import('node:'+'http')",
    "require(name)",
    "import { createRequire } from 'node:module'; createRequire(import.meta.url)('http')",
    "import { createRequire } from 'module'",
    "module.require('http')",
    "require.call(null,'http')",
    "require.apply(null,['http'])",
    "Reflect.get(globalThis,'fetch')",
    "Reflect.apply(globalThis, null, [])",
    "Reflect['get'](global,'fetch')",
    "import { execFile } from 'node:child_process'; execFile('curl', [])",
    "require('child_process')",
    "import { connect } from 'node:net'",
    "import { connect } from 'tls'",
    "import { createSocket } from 'node:dgram'",
    "process.getBuiltinModule(name)",
  ].map(code => ({ name: code, code, errors: [{ messageId: 'outbound' }] })),
});

test('only the outbound transport can import HTTP request', async () => {
  const eslint = new ESLint();
  const code = "import { request } from 'node:http'; request('https://example.test');";
  const lint = async filePath => (await eslint.lintText(code, { filePath }))[0].messages
    .filter(message => message.ruleId === 'taskcup/outbound-client');
  assert.equal((await lint('apps/api/src/core/outbound.ts')).length, 0);
  assert.equal((await lint('apps/api/src/core/access.ts')).length, 1);
});
