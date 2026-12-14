import assert from 'node:assert/strict';
import {readdirSync, readFileSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';

const root = new URL('../', import.meta.url).pathname;
const sources = [];
const walk = directory => {
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) walk(path);
    else if (path.endsWith('.ts') && !path.endsWith('.test.ts')) sources.push(readFileSync(path, 'utf8'));
  }
};
walk(join(root, 'apps/api/src'));
const messages = readFileSync(join(root, 'apps/web/src/modules/observability/messages.ts'), 'utf8');

test('every background job shown on the diagnostics page has a localized name', () => {
  const jobs = new Set();
  // Abstract retention bases are not jobs themselves; their concrete subclasses are.
  const classes = sources.flatMap(source => [...source.matchAll(/(abstract\s+)?class (\w+) extends (\w+)\b/g)]
    .map(([, abstract, name, base]) => ({abstract: !!abstract, name, base})));
  const bases = new Set(['Retention']);
  for (let grown = true; grown;) {
    grown = false;
    for (const {abstract, name, base} of classes)
      if (abstract && bases.has(base) && !bases.has(name)) { bases.add(name); grown = true; }
  }
  for (const {abstract, name, base} of classes) if (!abstract && bases.has(base)) jobs.add('retention.' + name);
  for (const source of sources)
    for (const [, name] of source.matchAll(/jobs\??\.register\('([^']+)'\)/g)) jobs.add(name);
  assert.ok(jobs.size > 10, 'discovered the registered jobs');
  const missing = [...jobs].filter(name => !messages.includes("'job." + name + "'"));
  assert.deepEqual(missing, []);
});
