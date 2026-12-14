import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Board } from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';

test('legacy board settings updates preserve minimum WIP and validate it against the new maximum', async t => {
  const ctx = await issueFixture(t);
  const list = '/projects/' + ctx.main.id + '/boards';
  const board = await response<Board>(await ctx.request(ctx.admin, list, 'POST', {name:'Склад', kind:'kanban'}), 201);
  const path = '/boards/' + board.id;
  const settings = {name:board.name, version:board.version, swimlanes:board.swimlanes,
    columns:board.columns.map((column, index) => index === 0 ? {...column, wipMinimum:3, wipLimit:8} : column)};
  const saved = await response<Board>(await ctx.request(ctx.admin, path, 'PATCH', settings), 200);
  const legacyColumns = saved.columns.map(column => { const legacy = {...column}; delete legacy.wipMinimum; return legacy; });
  const oldClient = {name:saved.name, version:saved.version, swimlanes:saved.swimlanes, columns:legacyColumns};
  const updated = await response<Board>(await ctx.request(ctx.admin, path, 'PATCH', oldClient), 200);
  assert.equal(updated.columns[0]?.wipMinimum, 3);
  await rejected(await ctx.request(ctx.admin, path, 'PATCH', {...oldClient, version:updated.version,
    columns:legacyColumns.map((column, index) => index === 0 ? {...column, wipLimit:2} : column)}), 400, 'INVALID_INPUT');
  const cleared = await response<Board>(await ctx.request(ctx.admin, path, 'PATCH', {...oldClient, version:updated.version,
    columns:legacyColumns.map((column, index) => index === 0 ? {...column, wipMinimum:null, wipLimit:2} : column)}), 200);
  assert.equal(cleared.columns[0]?.wipMinimum, null);
});
