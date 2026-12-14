import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {issueFixture, response} from './issues-fixture';

// The MCP catalogue in administration titles each tool from the web dictionary; a missing title shows a raw identifier.
const dictionary = readFileSync(join(__dirname, '..', '..', 'web', 'src', 'modules', 'mcp', 'messages.ts'), 'utf8');
const titles = new Map([...dictionary.matchAll(/'tool\.([A-Za-z0-9_]+)'\s*:\s*\[\s*'((?:[^'\\]|\\.)*)'\s*,\s*'((?:[^'\\]|\\.)*)'\s*\]/gu)]
  .map(([, name, ru, en]) => [name!, [ru!, en!]] as const));

test('every registered MCP tool has a title in every interface language', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const {items} = await response<{items: {name: string}[]}>(await f.request(f.admin, '/admin/mcp/tools'), 200);
  assert.ok(items.length > 20, 'the MCP inventory was not returned');
  const untitled = items.map(item => item.name).filter(name => !titles.get(name)?.every(title => title.trim()));
  assert.deepEqual(untitled, []);
});
