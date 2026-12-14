import { ESLint } from 'eslint';
import { expect, test } from 'vitest';

const lintProbes = ['apps/web/src/lint-probe.tsx', 'apps/api/src/lint-probe.ts'];
// A typed ESLint project service starts cold in each probe: alone it takes 2–3 s, beside a parallel
// unit run on a shared machine more than the default 5 s. The probes check verdicts, not speed.
const lintTimeout = 30_000;

test('UI lint rejects untranslated JSX and unformatted numeric and date output', async () => {
  const lint = new ESLint({overrideConfig:{languageOptions:{parserOptions:{
    project:false, projectService:{allowDefaultProject:lintProbes},
  }}}});
  const [result] = await lint.lintText(
    `export function Row({ count, stamp }: {count:number; stamp:Date}) {
       return <button title="Открыть">Задачи {count} {stamp.toISOString()}</button>;
     }`, {filePath: 'apps/web/src/lint-probe.tsx'},
  );
  expect(result?.messages.map(message => message.ruleId)).toEqual([
    'taskcup/display-values', 'taskcup/display-values', 'taskcup/display-values', 'taskcup/display-values',
  ]);
}, lintTimeout);

test('API lint rejects parallel operations sharing a PostgreSQL client and permits pooled or sequential work', async () => {
  const lint = new ESLint({overrideConfig:{languageOptions:{parserOptions:{
    project:false, projectService:{allowDefaultProject:lintProbes},
  }}}});
  const [result] = await lint.lintText(`
    import type { Pool, PoolClient } from 'pg';
    export async function load(pool: Pool, client: PoolClient, codes: string[]) {
      const read = (code: string, connection: Pick<PoolClient, 'query'>) => connection.query('SELECT $1', [code]);
      await Promise.all(codes.map((code) => read(code, client)));
      await Promise.all([client.query('SELECT 1'), client.query('SELECT 2')]);
      await Promise.all(codes.map((code) => read(code, pool)));
      for (const code of codes) await read(code, client);
    }
  `, {filePath: 'apps/api/src/lint-probe.ts'});
  expect(result?.messages.filter(({fatal}) => fatal)).toEqual([]);
  expect(result?.messages.map(({ruleId, line}) => ({ruleId, line}))).toEqual([
    {ruleId:'taskcup/no-parallel-client', line:5},
    {ruleId:'taskcup/no-parallel-client', line:6},
  ]);
}, lintTimeout);

test('API lint confines direct outbound transports to the core client', async () => {
  const lint = new ESLint({overrideConfig:{languageOptions:{parserOptions:{
    project:false, projectService:{allowDefaultProject:lintProbes},
  }}}});
  const [result] = await lint.lintText(`
    import type { Server } from 'node:http';
    import { STATUS_CODES } from 'node:http';
    import { request as send } from 'node:https';
    import http from 'http';
    import { fetch as load } from 'undici';
    const loader = globalThis['fetch'];
    export function run(url: string) { return fetch(url); }
    export const backend = import('axios');
    export const legacy = require('node:http2');
  `, {filePath: 'apps/api/src/lint-probe.ts'});
  expect(result?.messages.filter(({fatal}) => fatal)).toEqual([]);
  expect(result?.messages.filter(m => m.ruleId === 'taskcup/outbound-client').map(m => m.line)).toEqual([4,5,6,7,8,9,10]);
}, lintTimeout);

test('browser tests run the API without restarting when the shared workspace is rebuilt', async () => {
  const {readFile} = await import('node:fs/promises');
  const compose = await readFile('docker/compose.e2e.yaml', 'utf8');
  const api = /^ {2}api:\n((?: {4}.*\n|\s*\n)*)/m.exec(compose)?.[1] ?? '';
  const command = /^ {4}command: (.*)$/m.exec(api)?.[1] ?? '';
  expect(command).toMatch(/pnpm --filter @taskcup\/api start\b/);
  const {scripts} = JSON.parse(await readFile('apps/api/package.json', 'utf8')) as {scripts: Record<string, string>};
  expect(scripts.start).toBeDefined();
  expect(scripts.start).not.toMatch(/watch/);
});

test('development proxy answers an unavailable API with the service-unavailable envelope', async () => {
  const {EventEmitter} = await import('node:events');
  const {default: config} = await import('../apps/web/vite.config');
  const proxy = new EventEmitter();
  const options = Object.values((config as {server: {proxy: Record<string, {configure?: (proxy: InstanceType<typeof EventEmitter>) => void}>}}).server.proxy)[0]!;
  options.configure!(proxy);
  const sent: {status?: number; headers?: Record<string, string>; body?: string} = {};
  const res = {
    headersSent: false, writableEnded: false,
    writeHead(status: number, headers: Record<string, string>) { sent.status = status; sent.headers = headers; this.headersSent = true; return this; },
    end(body: string) { sent.body = body; this.writableEnded = true; },
  };
  proxy.emit('error', Object.assign(new Error('connect ECONNREFUSED'), {code: 'ECONNREFUSED'}), {}, res);
  expect(sent.status).toBe(503);
  expect(sent.headers?.['retry-after']).toBe('1');
  expect(JSON.parse(sent.body ?? '{}')).toEqual({error: {code: 'SERVICE_UNAVAILABLE', message: 'API temporarily unavailable'}});
});

test('administrators can set every plugin limit through the environment of the stack', async () => {
  const {readFile, readdir} = await import('node:fs/promises');
  const settings = new Set<string>();
  for (const file of await readdir('apps/api/src', {recursive:true})) {
    if (!file.endsWith('.ts')) continue;
    const source = await readFile('apps/api/src/' + file, 'utf8');
    for (const [, name] of source.matchAll(/(?:positiveSetting\(|process\.env\.|process\.env\[)'?(PLUGIN_[A-Z_]+)/g)) settings.add(name!);
  }
  expect(settings).toContain('PLUGIN_RUNTIME_PENDING_PER_APP');
  const compose = await readFile('compose.yaml', 'utf8');
  const example = await readFile('.env.example', 'utf8');
  const missing = [...settings].filter(name => !compose.includes(`  ${name}: \${${name}:-`) || !new RegExp(`^${name}=`, 'm').test(example));
  expect(missing).toEqual([]);
});

test('production web admission marks static probes and the HTTPS edge strips client-supplied markers', async () => {
  const {readFile} = await import('node:fs/promises');
  const web = await readFile('docker/production/web.mjs','utf8');
  const proxy = await readFile('docker/production/haproxy.cfg','utf8');
  const external = proxy.split('frontend https\n')[1]?.split('\nfrontend admission\n')[0];
  const internal = proxy.split('frontend admission\n')[1]?.split('\nbackend app_api\n')[0];
  const admit = web.split('async function admit(')[1]?.split('\nasync function file(')[0];
  expect(admit).toMatch(/'x-taskcup-network-probe':\s*'1'/);
  expect(external).toMatch(/http-request del-header X-Taskcup-Network-Probe/);
  expect(internal).not.toMatch(/del-header X-Taskcup-Network-Probe/);
});
