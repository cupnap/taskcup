import { afterEach, expect, it } from 'vitest';
import { actionRules, actions } from '../packages/shared/src/access';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

it.each([
  ['grants', 'boards.edit', 'duplicate'],
  ['events', 'boards.changed', 'duplicate'],
  ['schemas', 'boardSchema', 'duplicate'],
  ['grants', 'boards.hidden', 'duplicate'],
  ['grants', 'project.update', 'prefix'],
  ['events', 'board.changed', 'prefix'],
])('catalog rejects %s name %s (%s)', (kind, key, reason) => {
  const root = mkdtempSync(join(tmpdir(), 'taskcup-catalog-'));
  roots.push(root);
  cpSync('packages/shared/scripts', join(root, 'scripts'), { recursive: true });
  symlinkSync(join(process.cwd(), 'node_modules'), join(root, 'node_modules'));
  for (const owner of ['boards', 'sprints']) {
    const dir = join(root, 'src/modules', owner);
    mkdirSync(dir, { recursive: true });
    const declares = owner === 'sprints' || reason === 'duplicate';
    const fields = declares ? JSON.stringify({ [key]: {} }) : '{}';
    writeFileSync(
      join(dir, 'catalog.ts'),
      `export const grants = ${kind === 'grants' ? fields : '{}'} ${key === 'boards.hidden' ? 'as {}' : ''};
      export const events = ${kind === 'events' ? fields : '{}'};`,
    );
    writeFileSync(
      join(dir, 'schemas.ts'),
      kind === 'schemas' ? `export const ${key} = 1;` : 'export {};',
    );
  }
  const result = spawnSync(
    process.execPath,
    [join(root, 'scripts/catalog.mjs')],
    { encoding: 'utf8' },
  );
  expect(result.status).toBe(1);
  expect(result.stderr.toLowerCase()).toContain(reason);
  expect(result.stderr).toContain(key);
  expect(result.stderr).toContain('sprints');
  if (reason === 'duplicate') expect(result.stderr).toContain('boards');
});

it('every catalog action declares exactly one of a token scope, a session-only reason or a plugin credential', () => {
  const undecided = actions.filter(action => {
    const rule: {tokenScope?: string; sessionOnly?: unknown; pluginCredential?: boolean} = actionRules[action];
    const sessionOnly = typeof rule.sessionOnly === 'string' && rule.sessionOnly.trim().length > 0;
    return [!!rule.tokenScope, sessionOnly, rule.pluginCredential === true].filter(Boolean).length !== 1;
  });
  expect(undecided).toEqual([]);
});
