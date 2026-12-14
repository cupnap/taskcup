import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Board, BoardIssue, BoardOverview, Issue, Page } from '@taskcup/shared';
import { issueFixture, rejected, response, type IssueTestUser } from './issues-fixture';

test('a security level hides the card, its points, card lookup and rank anchoring on the board until the level is lifted', async (t) => {
  const f = await issueFixture(t);
  const board = await response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {name: 'Склад «Юг»', kind: 'kanban'}), 201);
  const path = '/boards/' + board.id;
  const create = async (title: string, storyPoints: number) =>
    response<Issue>(await f.request(f.member, f.list, 'POST', {title, extensions: {storyPoints}}), 201);
  const shown = await create('Сверить остатки паллет', 3);
  const secret = await create('Расследовать недостачу', 13);
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST',
    {name: 'Служба безопасности', principals: ['role:admin']}), 201);
  const security = '/issues/' + secret.key + '/security';
  await response(await f.request(f.admin, security, 'PUT', {levelId: level.id}), 204);
  const todo = board.columns[0]!.id;
  async function view(who: IssueTestUser, hidden: boolean) {
    const ids = hidden ? [shown.id] : [secret.id, shown.id].sort();
    const cards = await response<Page<BoardIssue>>(await f.request(who, path + '/cards?limit=100'), 200);
    assert.deepEqual(cards.items.map(({id}) => id).sort(), ids);
    const overview = await response<BoardOverview>(await f.request(who, path + '/overview'), 200);
    const column = overview.columns.find(({columnId}) => columnId === todo)!;
    assert.deepEqual({count: column.count, points: column.points}, hidden ? {count: 1, points: 3} : {count: 2, points: 16});
    const lookup = await f.request(who, path + '/cards/' + secret.id);
    assert.equal(lookup.status, hidden ? 404 : 200);
  }
  await view(f.admin, false);
  await view(f.member, true);
  await view(f.viewer, true);
  await rejected(await f.request(f.member, path + '/move', 'POST', {version: board.version, issueIds: [shown.id], beforeId: secret.id}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.member, path + '/move', 'POST', {version: board.version, issueIds: [secret.id]}), 404, 'NOT_FOUND');
  await response(await f.request(f.admin, security, 'PUT', {levelId: null}), 204);
  await view(f.member, false);
});

test('plain Scrum backlog uses the same signed rank cursor after filtering hidden work items',async t => {
  const f = await issueFixture(t);
  const boards = '/projects/'+f.main.id+'/boards';
  const {items:[board]} = await response<Page<Board>>(await f.request(f.viewer,boards),200);
  assert.ok(board);
  const create = async (title:string) => response<Issue>(await f.request(f.member,f.list,'POST',{title}),201);
  const first = await create('Пересчитать вечернюю поставку');
  const hidden = await create('Проверить отчёт внутреннего контроля');
  const last = await create('Заказать дополнительные паллеты');
  const level = await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{
    name:'Внутренняя проверка',principals:['role:admin'],
  }),201);
  await response(await f.request(f.admin,'/issues/'+hidden.key+'/security','PUT',{levelId:level.id}),204);
  const path = '/boards/'+board.id+'/cards?view=backlog&limit=1';
  const head = await response<Page<BoardIssue>>(await f.request(f.viewer,path),200);
  assert.deepEqual(head.items.map(({id}) => id),[first.id]);
  assert.ok(head.nextCursor);
  const tail = await response<Page<BoardIssue>>(await f.request(f.viewer,path+'&cursor='+head.nextCursor),200);
  assert.deepEqual(tail.items.map(({id}) => id),[last.id]);
  assert.equal(tail.nextCursor,null);
});
