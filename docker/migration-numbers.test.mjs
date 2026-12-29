import assert from 'node:assert/strict';
import {readFile, readdir} from 'node:fs/promises';
import test from 'node:test';
import {compareMigrations} from '../apps/api/src/migration-order.cjs';

// migrate refuses to start on two migrations with the same number, even in different modules. Branches
// pick numbers independently, so a merge can bring a duplicate: catch it in lint, not at the first start.
test('every migration has a well-formed name and a number no other migration uses', async () => {
  const root = new URL('../apps/api/migrations/', import.meta.url);
  const owners = new Map();
  const problems = [];
  for (const group of await readdir(root)) {
    for (const file of await readdir(new URL(group + '/', root))) {
      if (!/^\d{4}_[a-z0-9_]+\.sql$/.test(file)) {
        problems.push(group + '/' + file + ': invalid name');
        continue;
      }
      const number = file.slice(0, 4);
      const other = owners.get(number);
      if (other) problems.push(group + '/' + file + ': number ' + number + ' is already used by ' + other);
      else owners.set(number, group + '/' + file);
    }
  }
  assert.deepEqual(problems, []);
});

test('compatibility views are applied after the schema they combine', () => {
  const names = ['import/4153_import_project_permissions_after_schema.sql', 'links/4049_links_project_permissions_after_schema.sql',
    'incidents/4059_incidents_ecosystem_permission_rules.sql', 'links/4044_links_update_kind_counts.sql'];
  assert.deepEqual(names.sort(compareMigrations), [
    'links/4044_links_update_kind_counts.sql',
    'incidents/4059_incidents_ecosystem_permission_rules.sql',
    'links/4049_links_project_permissions_after_schema.sql',
    'import/4153_import_project_permissions_after_schema.sql',
  ]);
});

// A rolling upgrade refuses a pending migration that release-compatibility.json does not declare as an
// expansion. The migration that opens a release family needs maintenance and is declared by that family.
test('every new migration declares whether it can run during a rolling upgrade', async () => {
  const manifest = JSON.parse(await readFile(new URL('./production/release-compatibility.json', import.meta.url), 'utf8'));
  const earlier = (await readFile(new URL('./migration-unclassified.txt', import.meta.url), 'utf8')).split('\n');
  const declared = new Set([...earlier, ...Object.keys(manifest.rollingMigrations), ...manifest.releases.map(release => release.introducedBy)]);
  const files = (await readdir(new URL('../apps/api/migrations/', import.meta.url), {recursive: true})).filter(file => file.endsWith('.sql'));
  assert.ok(files.length > 0);
  assert.deepEqual(files.filter(file => !declared.has(file.split('/').at(-1))), []);
});
