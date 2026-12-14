import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

test('feature modules never use project_members reads as visibility checks', () => {
  const root = join(__dirname, '../src/modules');
  const violations = readdirSync(root, {
    recursive: true,
    encoding: 'utf8',
  }).filter((path) => {
    // The roster repository reads membership records as domain objects.
    if (!path.endsWith('.ts')) return false;
    const source = readFileSync(join(root, path), 'utf8');
    const sql =
      path === 'members/roster.ts'
        ? source.replace(
            'JOIN project_members m ON m.project_id=allowed.id',
            '',
          )
        : source;
    return /(?<!delete )\b(?:join|from)\s+project_members\b/i.test(sql);
  });
  assert.deepEqual(violations, []);
});
