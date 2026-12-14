import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test, type TestContext} from 'node:test';
import type {Board, Issue} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

async function fixture(t: TestContext) {
  const f = await issueFixture(t);
  const {rows: [board]} = await f.db.pool.query<{id:string;version:number;publicId:string}>(
    "SELECT id,version,rest_id::text AS \"publicId\" FROM boards WHERE project_id=$1 AND kind='scrum'", [f.main.id],
  );
  const agile = '/../rest/agile/1.0';
  const boardPath = agile + '/board/' + board!.publicId;
  const create = async (title: string) =>
    response<Issue>(await f.request(f.member, f.list, 'POST', {title}), 201);
  return {...f, agile, board:board!, boardPath, create};
}

type AgilePage<T> = {values:T[]; nextPageToken:string|null; isLast:boolean};
type Sprint = {id:number; originBoardId:number; state:'future'|'active'|'closed'; name:string; startDate:string|null};
type Card = {id:string; key:string; fields:{summary:string; sprint:{id:number}|null}};
type IssuePage = {issues:Card[]; nextPageToken:string|null; isLast:boolean;startAt:number;total:number};

test('Agile 1.0 board, configuration and quick filters follow Jira board resources (https://developer.atlassian.com/cloud/jira/software/rest/api-group-board/)', async t => {
  const f = await fixture(t);
  const {request, admin, viewer, outsider, agile, board, boardPath} = f;
  const detail = await response<{id:number; type:string}>(await request(viewer, boardPath), 200);
  assert.equal(detail.type, 'scrum');
  const listing = await response<AgilePage<{id:number}>>(await request(viewer, agile + '/board?type=scrum&maxResults=1'), 200);
  assert.deepEqual(listing.values.map(v => v.id), [Number(board.publicId)]);
  const nativePath = '/boards/' + board.id;
  const native = await response<Board>(await request(admin, nativePath), 200);
  const configured = await response<Board>(await request(admin, nativePath, 'PATCH', {
    version: native.version, name: native.name, swimlanes: native.swimlanes, columns: native.columns,
    quickFilters: [{name:'Приёмка', q:'summary ~ "пломба"'}],
  }), 200);
  const configuration = await response<{columnConfig:{columns:{statuses:{id:string}[]}[]};ranking:{rankCustomFieldId:number}}>(
    await request(viewer, boardPath + '/configuration'), 200,
  );
  assert.deepEqual(configuration.columnConfig.columns.map(c => c.statuses.map(s => s.id)), native.columns.map(c => c.statusIds));
  assert.ok(Number.isInteger(configuration.ranking.rankCustomFieldId));
  const filterId = configured.quickFilters[0]!.id;
  const filters = await response<AgilePage<{id:string; name:string; jql:string}>>(await request(viewer, boardPath + '/quickfilter'), 200);
  assert.deepEqual(filters.values.map(({id,name,jql}) => ({id,name,jql})), [{id:filterId, name:'Приёмка', jql:'summary ~ "пломба"'}]);
  assert.deepEqual(await response(await request(viewer, boardPath + '/quickfilter/' + filterId), 200), filters.values[0]);
  const hidden = await response(await request(outsider, boardPath + '/configuration'), 404);
  assert.deepEqual(hidden, await response(await request(outsider, agile + '/board/' + randomUUID() + '/configuration'), 404));
  await rejected(await request(viewer, boardPath + '/quickfilter/invalid'), 400, 'INVALID_INPUT');
  await rejected(await request(viewer, agile + '/board?startAt=-1'), 400, 'INVALID_INPUT');
  const {secret} = await response<{secret:string}>(await request(viewer,'/profile/tokens','POST',{
    name:'Только чтение досок',scopes:['read'],
  }),201);
  const headers = {authorization:'Bearer ' + secret};
  const authenticated = new URL('/rest/agile/1.0/board/' + board.id,f.base);
  assert.deepEqual(await response(await fetch(authenticated,{headers}),200),detail);
  await rejected(await fetch(authenticated,{method:'DELETE',headers}),403,'FORBIDDEN');

  const spec = await response<{paths:Record<string,{get:{servers:{url:string}[];'x-token-scopes':string[]}}>}>(await fetch(f.base + '/openapi.json'), 200);
  for (const suffix of ['/configuration','/quickfilter','/backlog','/sprint']) {
    const operation = spec.paths['/rest/agile/1.0/board/{boardId}' + suffix]!.get;
    assert.deepEqual(operation.servers, [{url:'/'}]);
    assert.ok(operation['x-token-scopes'].includes('read'));
  }
});

test('Agile sprint and backlog preserve filtered visibility and use signed rank paging (https://developer.atlassian.com/cloud/jira/software/rest/api-group-sprint/)', async t => {
  const f = await fixture(t);
  const {request, member, viewer, admin, outsider, agile, board, boardPath} = f;
  const start = '2026-12-01T15:22:00.000+10:00';
  const makeSprint = {name:'Приёмка рельсов', goal:'Сверить допуски', originBoardId:board.id, startDate:start, endDate:'2026-12-14T01:22:00.000+10:00'};
  await rejected(await request(viewer, agile + '/sprint', 'POST', makeSprint), 403, 'FORBIDDEN');
  const sprint = await response<Sprint>(await request(member, agile + '/sprint', 'POST', makeSprint), 201);
  assert.equal(sprint.state, 'future');
  assert.equal(sprint.originBoardId,Number(board.publicId));
  assert.equal(sprint.name, makeSprint.name);
  assert.equal(sprint.startDate, '2026-12-01');
  assert.deepEqual((await response<AgilePage<Sprint>>(await request(viewer, boardPath + '/sprint?state=future'), 200)).values, [sprint]);
  const sprintPath = agile + '/sprint/' + sprint.id;
  assert.deepEqual(await response(await request(viewer, sprintPath), 200), sprint);
  await rejected(await request(outsider, sprintPath), 404, 'NOT_FOUND');
  await rejected(await request(member, sprintPath, 'POST', {startDate:'не дата'}), 400, 'INVALID_INPUT');
  const a = await f.create('Проверить маркировку');
  const b = await f.create('Зарегистрировать пломбу № 42');
  const c = await f.create('Секретные допуски подрядчика');
  const level = await response<{id:string}>(await request(admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name:'Закрытая приёмка', principals:['role:admin'],
  }), 201);
  await response(await request(admin, '/issues/' + c.key + '/security', 'PUT', {levelId:level.id}), 204);
  const backlog = boardPath + '/backlog';
  const first = await response<IssuePage>(await request(viewer, backlog + '?maxResults=1'), 200);
  assert.equal(first.issues[0]?.key, a.key);
  assert.ok(first.nextPageToken);
  assert.equal(first.total,2);
  assert.equal(first.startAt,0);
  const next = await response<IssuePage>(await request(viewer, backlog + '?maxResults=1&nextPageToken=' + first.nextPageToken), 200);
  assert.deepEqual(next.issues.map(i => i.fields.summary), [b.title]);
  assert.equal(next.isLast,true);
  assert.equal(next.startAt,1);
  assert.deepEqual(next,await response(await request(viewer,backlog+'?maxResults=1&startAt=1'),200));
  await rejected(await request(viewer, backlog + '?nextPageToken=forged'), 400, 'INVALID_INPUT');
  await rejected(await request(member, sprintPath + '/issue', 'POST', {issues:[c.key]}), 404, 'NOT_FOUND');
  await response(await request(member, sprintPath + '/issue', 'POST', {issues:[b.key]}), 204);
  const sprintIssues = await response<IssuePage>(await request(viewer, sprintPath + '/issue'), 200);
  assert.deepEqual(sprintIssues.issues.map(i => [i.key,i.fields.sprint?.id]), [[b.key,sprint.id]]);
  assert.deepEqual((await response<IssuePage>(await request(viewer, backlog), 200)).issues.map(i => i.key), [a.key]);
  const active = await response<Sprint>(await request(member, sprintPath, 'POST', {state:'active'}), 200);
  assert.equal(active.state, 'active');
  const closed = await response<Sprint>(await request(member, sprintPath, 'POST', {state:'closed'}), 200);
  assert.equal(closed.state, 'closed');
  await rejected(await request(member, sprintPath + '/issue', 'POST', {issues:[a.key]}), 409, 'SPRINT_COMPLETED');
  assert.deepEqual((await response<IssuePage>(await request(viewer, backlog), 200)).issues.map(i => i.key), [a.key,b.key]);
});

test('Agile rank validates the batch and masks hidden anchors (https://developer.atlassian.com/cloud/jira/software/rest/api-group-issue/)', async t => {
  const f = await fixture(t);
  const {request, member, viewer, agile, boardPath} = f;
  const a = await f.create('Рабочий лист');
  const b = await f.create('Акт приёмки');
  const rankPath = agile + '/issue/rank';
  const requestBody = {issues:[b.id], rankBeforeIssue:a.key};
  await rejected(await request(viewer, rankPath, 'PUT', requestBody), 403, 'FORBIDDEN');
  await rejected(await request(member, rankPath, 'PUT', {...requestBody, issues:Array.from({length:51}, randomUUID)}), 400, 'INVALID_INPUT');
  await rejected(await request(member, rankPath, 'PUT', {...requestBody, rankBeforeIssue:'SHIP-999999'}), 404, 'NOT_FOUND');
  await response(await request(member, rankPath, 'PUT', requestBody), 204);
  assert.deepEqual((await response<IssuePage>(await request(viewer, boardPath + '/issue'), 200)).issues.map(i => i.key), [b.key,a.key]);
});

test('Agile continuation keeps the signed first-page total and rechecks issue visibility', async t => {
  const f = await fixture(t);
  const firstIssue = await f.create('Сверить грузовую ведомость');
  const restricted = await f.create('Проверить закрытый реестр');
  const archived = await f.create('Заявка на отменённую разгрузку');
  const last = await f.create('Подписать акт разгрузки');
  await response(await f.request(f.admin,'/issues/'+archived.key+'/archive','POST'),204);
  const route = f.boardPath + '/backlog?maxResults=1';
  const page = async (path:string) => response<IssuePage>(await f.request(f.viewer,path),200);
  const first = await page(route);
  assert.equal(first.total,3);
  assert.equal(first.issues[0]?.key,firstIssue.key);
  assert.ok(first.nextPageToken);

  const level = await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{
    name:'Комиссия по допускам',principals:['role:admin'],
  }),201);
  await response(await f.request(f.admin,'/issues/'+restricted.key+'/security','PUT',{levelId:level.id}),204);
  const continuation = await page(route + '&nextPageToken=' + first.nextPageToken);
  assert.deepEqual(continuation.issues.map(({key})=>key),[last.key]);
  assert.equal(continuation.total,first.total);
  assert.equal(continuation.isLast,true);
  assert.equal((await page(route)).total,2);

  const [payload,signature] = first.nextPageToken.split('.');
  const tuple = JSON.parse(Buffer.from(payload!,'base64url').toString()) as string[];
  const forged = Buffer.from(JSON.stringify([...tuple.slice(0,2),'999999'])).toString('base64url') + '.' + signature;
  await rejected(await f.request(f.viewer,route + '&nextPageToken=' + forged),400,'INVALID_INPUT');
});
