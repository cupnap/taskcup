import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {createTestServer} from './harness';

const lists = [
  /\b\w*[Tt]ables?\w*\s*(?::[^=\n]+)?=\s*\[([^\]]*)\]/g,
  /\b(?:disablePerfAutoAnalyze|analyzePerfTables)\([^[)]*\[([^\]]*)\]/g,
];
const statements = /\b(?:ALTER TABLE|ANALYZE|VACUUM(?: ANALYZE)?|TRUNCATE(?: TABLE)?|INSERT INTO|DELETE FROM|UPDATE)\s+(?:ONLY\s+)?([a-z_][a-z0-9_]*)\b/g;
const reads = /(?<!DISTINCT )\b(?:FROM|JOIN)\s+(?:ONLY\s+)?([a-z_][a-z0-9_]*)\b(?!\s*\()/g;
const extractField = /\bEXTRACT\s*\(\s*(?:[a-z_][a-z0-9_]*|'[^']+')\s+FROM\b/gi;
const ctes = /\b([a-z_][a-z0-9_]*)\s*(?:\([^()]*\)\s*)?AS\s+(?:NOT\s+)?(?:MATERIALIZED\s+)?\(/g;
const created = /\bCREATE (?:TEMP |TEMPORARY |UNLOGGED )?(?:TABLE|VIEW|MATERIALIZED VIEW) (?:IF NOT EXISTS )?([a-z_][a-z0-9_]*)/g;

function namedTables(source: string) {
  const own = new Set([...source.matchAll(created), ...source.matchAll(ctes)].map(match => match[1]!));
  // EXTRACT uses FROM within an expression. A subquery inside the expression still has a relation.
  const relationReads = source.replace(extractField, '').matchAll(reads);
  return [
    ...lists.flatMap(pattern => [...source.matchAll(pattern)].flatMap(([, list]) => [...list!.matchAll(/'([a-z_][a-z0-9_]*)'/g)].map(match => match[1]!))),
    ...[...source.matchAll(statements), ...relationReads].map(match => match[1]!),
  ].filter(name => !own.has(name));
}

// Perf datasets run only in the nightly window; a table removed by a migration must fail here first.
function referencedTables() {
  const files = [
    ...readdirSync(__dirname).filter(file => /perf/.test(file) && file.endsWith('.ts') && join(__dirname, file) !== __filename).map(file => join(__dirname, file)),
    join(__dirname, '../src/seed-perf.ts'),
  ];
  const tables = new Map<string, string>();
  for (const file of files) {
    const source = readFileSync(file, 'utf8').replace(/^\s*\/\/.*$/gm, '');
    for (const name of namedTables(source)) tables.set(name, file.slice(file.lastIndexOf('/') + 1));
  }
  return tables;
}

test('The extractor sees tables that a perf file only reads', () => {
  const source = 'await pool.query(`WITH recent(id) AS MATERIALIZED (SELECT id FROM issues) SELECT count(*) FROM recent r\n' +
    '  JOIN query_issue_numbers n ON n.issue_id=r.id CROSS JOIN generate_series(1,3) WHERE n.value IS DISTINCT FROM other`)';
  assert.deepEqual(namedTables(source), ['issues', 'query_issue_numbers']);
});

test('The extractor distinguishes a date expression from subquery relations', () => {
  const source = 'SELECT extract(dow FROM current_date), EXTRACT(epoch FROM (SELECT sent_at FROM notifications))';
  assert.deepEqual(namedTables(source), ['notifications']);
});

test('Perf fixtures and datasets name only tables that exist after all migrations', async t => {
  const tables = referencedTables();
  assert.ok(tables.size >= 40, 'the extractor found only ' + tables.size + ' table names');
  const server = await createTestServer();
  t.after(() => server.close());
  const {rows} = await server.db.pool.query<{name: string}>(
    'SELECT name FROM unnest($1::text[]) name WHERE to_regclass(name) IS NULL ORDER BY name', [[...tables.keys()]]);
  assert.deepEqual(rows.map(({name}) => name + ' (' + tables.get(name) + ')'), []);
});
