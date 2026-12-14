import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Board, BoardIssue, BoardOverview, Issue, Page } from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';

test('Kanban hides completed issues after the configured age, including live card updates and counts', async t => {
  const ctx = await issueFixture(t);
  const base = '/projects/' + ctx.main.id + '/boards';
  const board = await response<Board>(await ctx.request(ctx.admin, base, 'POST', {name:'Поставка', kind:'kanban'}), 201);
  const path = '/boards/' + board.id;
  const settings = {name:board.name, version:board.version, swimlanes:board.swimlanes, columns:board.columns, hideDoneAfterDays:14};
  await rejected(await ctx.request(ctx.member, path, 'PATCH', settings), 403, 'FORBIDDEN');
  await rejected(await ctx.request(ctx.outsider, path), 404, 'NOT_FOUND');
  const configured = await response<Board & {hideDoneAfterDays: number}>(await ctx.request(ctx.admin, path, 'PATCH', settings), 200);
  assert.equal(configured.hideDoneAfterDays, 14);
  const done = configured.statuses.find(status => status.category === 'done')!;
  const create = async (title: string, statusId: string) => response<Issue>(await ctx.request(ctx.member, ctx.list, 'POST', {title, statusId}), 201);
  const old = await create('Давно принятый груз', done.id);
  const fresh = await create('Недавно принятый груз', done.id);
  const active = await create('Готовится к отгрузке', configured.statuses.find(status => status.category === 'todo')!.id);
  await ctx.db.pool.query("UPDATE issues SET resolved_at=now()-interval '15 days',updated_at=now() WHERE id=$1", [old.id]);
  const cards = await response<Page<BoardIssue>>(await ctx.request(ctx.viewer, path + '/cards'), 200);
  assert.deepEqual(new Set(cards.items.map(item => item.id)), new Set([fresh.id, active.id]));
  const overview = await response<BoardOverview>(await ctx.request(ctx.viewer, path + '/overview'), 200);
  assert.equal(overview.columns.find(column => column.columnId === configured.columns.find(column => column.statusIds.includes(done.id))!.id)?.count, 1);
  assert.deepEqual(await response(await ctx.request(ctx.viewer, path + '/cards/' + old.id), 200), {items:[]});
  await rejected(await ctx.request(ctx.outsider, path + '/cards/' + old.id), 404, 'NOT_FOUND');
  const reopened = await response<{kind:string}>(await ctx.request(ctx.member, path + '/move', 'POST', {
    version:configured.version, issueIds:[old.id], columnId:configured.columns.find(column => column.statusIds.includes(active.statusId))!.id,
  }), 200);
  assert.equal(reopened.kind, 'moved');
  const completedAgain = await response<{kind:string}>(await ctx.request(ctx.member, path + '/move', 'POST', {
    version:configured.version, issueIds:[old.id], columnId:configured.columns.find(column => column.statusIds.includes(done.id))!.id,
  }), 200);
  assert.equal(completedAgain.kind, 'moved');
  const afterReopening = await response<{items:BoardIssue[]}>(await ctx.request(ctx.viewer, path + '/cards/' + old.id), 200);
  assert.equal(afterReopening.items[0]?.id, old.id);
  await ctx.db.pool.query("UPDATE issues SET resolved_at=now()-interval '15 days' WHERE id=$1", [old.id]);
  const kept = await response<Board & {hideDoneAfterDays:number}>(await ctx.request(ctx.admin, path, 'PATCH', {
    name:configured.name, version:configured.version, swimlanes:configured.swimlanes, columns:configured.columns,
  }), 200);
  assert.equal(kept.hideDoneAfterDays, 14);
  await rejected(await ctx.request(ctx.admin, path, 'PATCH', {...settings, version:kept.version, hideDoneAfterDays:-1}), 400, 'INVALID_INPUT');
  const reset = await response<Board>(await ctx.request(ctx.admin, path, 'PATCH', {...settings, version:kept.version, hideDoneAfterDays:null}), 200);
  assert.equal((reset as Board & {hideDoneAfterDays: number | null}).hideDoneAfterDays, null);
  const restored = await response<Page<BoardIssue>>(await ctx.request(ctx.viewer, path + '/cards'), 200);
  assert.ok(restored.items.some(item => item.id === old.id));
});
