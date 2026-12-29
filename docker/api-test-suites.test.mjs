import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readdir, readFile} from 'node:fs/promises';
import {join, relative} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const api = join(root, 'apps/api');
const largeSeedRows = 10_000;

function list(target) {
  return execFileSync('make', ['--no-print-directory', '-s', target], {
    cwd: root,
    env: {...process.env, API_TESTS: undefined, MAKEFLAGS: undefined, MFLAGS: undefined, MAKEOVERRIDES: undefined},
    encoding: 'utf8',
  }).trim().split(/\s+/).filter(Boolean);
}

function seriesIsLarge(sql, parameter = () => undefined) {
  const bound = value => value.startsWith('$') ? parameter(Number(value.slice(1)) - 1) : Number(value);
  for (const [, start, end] of sql.matchAll(/\bgenerate_series\(\s*(\$?\d+)(?:::\w+)?\s*,\s*(\$?\d+)(?:::\w+)?\s*\)/gi)) {
    if (bound(end) - bound(start) + 1 >= largeSeedRows) return true;
  }
  return false;
}

function collect(node, predicate) {
  const matches = [];
  function visit(child) {
    if (predicate(child)) matches.push(child);
    ts.forEachChild(child, visit);
  }
  visit(node);
  return matches;
}

function usesLargeDataset(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const knownSeeds = new Map([
    ['seedPerfIssues', 2], ['perfIssues', 1], ['copies', 2], ['crowd', 1],
  ]);
  const seedFunctions = new Map(knownSeeds);
  for (const statement of source.statements.filter(ts.isImportDeclaration)) {
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const {propertyName, name} of bindings.elements) {
      const imported = (propertyName ?? name).text;
      if (/Dataset$/.test(imported) || /-dataset$/.test(statement.moduleSpecifier.text)) return true;
      if (knownSeeds.has(imported)) seedFunctions.set(name.text, knownSeeds.get(imported));
    }
  }
  if (text.startsWith('// @dataset-cache\n')) return true;

  const values = new Map(collect(source, ts.isVariableDeclaration)
    .filter(node => ts.isIdentifier(node.name) && node.initializer && ts.isNumericLiteral(node.initializer))
    .map(node => [node.name.text, Number(node.initializer.text)]));
  const size = node => {
    if (node && ts.isNumericLiteral(node)) return Number(node.text);
    if (node && ts.isIdentifier(node)) return values.get(node.text);
    return undefined;
  };
  for (const call of collect(source, ts.isCallExpression)) {
    const name = ts.isIdentifier(call.expression) ? call.expression.text : '';
    if (seedFunctions.has(name) && size(call.arguments[seedFunctions.get(name)]) >= largeSeedRows) return true;
    const [sql, parameters] = call.arguments;
    if (sql && ts.isStringLiteralLike(sql) && parameters && ts.isArrayLiteralExpression(parameters)
      && seriesIsLarge(sql.text, index => size(parameters.elements[index]))) return true;
  }
  const strings = collect(source, node => ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node));
  return strings.some(({text: literal}) => seriesIsLarge(literal));
}

test('scale lint recognizes cache, direct and parameterized seeds at the row threshold', () => {
  const inspect = text => usesLargeDataset('sample.api.test.ts', text);
  assert.ok(inspect('// @dataset-cache\n'));
  assert.ok(inspect("import {seedPerfIssues as seed} from '../src/seed-perf'; const count=10_000; seed(db,'SHIP',count);"));
  assert.ok(inspect("await pool.query('INSERT INTO items SELECT n FROM generate_series(1,10000) n');"));
  assert.ok(inspect("const count=10_000; await pool.query('INSERT INTO items SELECT n FROM generate_series(1,$1::int) n', [count]);"));
  assert.ok(!inspect("await seedPerfIssues(pool,'SHIP',9_999); await pool.query('SELECT n FROM generate_series(10000,10005) n');"));
});

test('the API suites contain every API test file exactly once', async () => {
  const apiTests = async directory => (await readdir(join(root, directory), {recursive: true, withFileTypes: true}))
    .filter(entry => entry.isFile() && entry.name.endsWith('.api.test.ts') && !entry.parentPath.includes('node_modules'))
    .map(entry => relative(api, join(entry.parentPath, entry.name)));
  const all = [...await apiTests('apps/api/test'), ...await apiTests('plugins'), '../../plugins/confluence/integration.test.ts'];
  const behavior = list('test-api-list');
  const scale = list('test-api-scale-list');
  assert.deepEqual([...behavior, ...scale].sort(), all.sort());
});

test('explicit API selections reach both test runners with their fixtures', () => {
  const files = 'test/ai-chat.api.test.ts test/mail-comment-visibility.api.test.ts';
  for (const target of ['test-api', 'test-api-scale']) {
    const command = execFileSync('make', ['--no-print-directory', '--dry-run', target, 'API_TESTS=' + files], {
      cwd: root,
      env: {...process.env, MAKEFLAGS:undefined, MFLAGS:undefined, MAKEOVERRIDES:undefined},
      encoding: 'utf8',
    });
    assert.ok(command.includes('for file in ' + files + ';'), target + ' dropped the explicit file selection');
    assert.match(command, /--wait test-db\s+greenmail.*\bai-fixture\b/, target + ' skipped a required fixture');
  }
});

test('API tests with cached datasets or large seeds are assigned to test-api-scale', async () => {
  const misplaced = [];
  for (const file of list('test-api-list')) {
    if (usesLargeDataset(file, await readFile(join(api, file), 'utf8'))) misplaced.push(file);
  }
  assert.deepEqual(misplaced, [], 'Add these files to docker/api-scale-tests.txt');
});

test('test-api refuses files with large datasets before starting containers', () => {
  const dryRun = (target, files) => execFileSync('make', ['--no-print-directory', '--dry-run', target, 'API_TESTS=' + files], {
    cwd: root,
    env: {...process.env, MAKEFLAGS: undefined, MFLAGS: undefined, MAKEOVERRIDES: undefined},
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const calendar = 'test/dashboard-calendar-plan.api.test.ts';
  for (const file of [calendar, 'test/issues.perf.ts'])
    assert.throws(() => dryRun('test-api', 'test/goals.api.test.ts ' + file), /Large datasets run only through make test-api-scale/);
  assert.match(dryRun('test-api-scale', calendar), /-e TEST_LARGE_DATASETS=1 /);
  assert.match(dryRun('test-api', 'test/goals.api.test.ts'), /-e TEST_LARGE_DATASETS= /);
});

test('an empty API selection fails instead of reporting success', () => {
  for (const target of ['test-api', 'test-api-scale'])
    assert.throws(() => execFileSync('make', ['--no-print-directory', '--dry-run', target, 'API_TESTS='], {
      cwd: root,
      env: {...process.env, MAKEFLAGS: undefined, MFLAGS: undefined, MAKEOVERRIDES: undefined},
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }), /No API tests selected/);
});
