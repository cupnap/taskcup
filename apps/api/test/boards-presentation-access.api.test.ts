import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Board, BoardIssue, BoardOverview, Issue, Page} from '@taskcup/shared';
import {issueFixture, response, type IssueTestUser} from './issues-fixture';

test('presentation rules fail closed when a referenced filter is private or deleted', async t => {
  const f = await issueFixture(t);
  const board = await response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards',
    'POST', {name: 'Проверка грузовых деклараций', kind: 'kanban'}), 201);
  const filter = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Внутренние проверки', q: 'labels = "задержка"', share: {kind: 'private'},
  }), 201);
  const filterPath = '/query/filters/' + filter.id;
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Уточнить время досмотра машины', labels: ['задержка'],
  }), 201);
  const q = 'filter = ' + filter.id;
  const path = '/boards/' + board.id;
  const settings = {
    name: board.name, columns: board.columns, swimlanes: 'query',
    presentation: {
      lanes: [{name: 'Досмотр', q}],
      colors: {mode: 'query', rules: [{q, color: '#c53b34'}, {q: 'labels = "задержка"', color: '#7c5f06'}]},
    },
  };
  const configured = await response<Board>(await f.request(f.admin, path, 'PATCH', {
    ...settings, version: board.version,
  }), 200);
  const read = async (actor: IssueTestUser) => {
    const {items} = await response<Page<BoardIssue>>(await f.request(actor, path + '/cards'), 200);
    return items.map(({id, laneId, color}) => ({id, laneId, color}));
  };
  assert.deepEqual(await read(f.admin), [{id: issue.id, laneId: 'query:0', color: '#c53b34'}]);
  assert.deepEqual(await read(f.viewer), [{id: issue.id, laneId: 'other', color: '#7c5f06'}]);
  assert.equal((await response<Page<BoardIssue>>(await f.request(f.viewer, path + '/cards?laneId=query:0'), 200)).items.length, 0);

  await response(await f.request(f.admin, filterPath, 'PATCH', {share: {kind: 'all'}}), 200);
  assert.deepEqual(await read(f.viewer), await read(f.admin));
  await response(await f.request(f.admin, path, 'PATCH', {
    ...settings, version: configured.version, presentation: {...settings.presentation, kanbanSubFilter: q},
  }), 200);
  await response(await f.request(f.admin, filterPath, 'PATCH', {share: {kind: 'private'}}), 200);
  assert.equal((await read(f.admin)).length, 1);
  assert.deepEqual(await read(f.viewer), []);
  assert.deepEqual(await response(await f.request(f.viewer, path + '/cards/' + issue.id), 200), {items: []});
  const overview = await response<BoardOverview>(await f.request(f.viewer, path + '/overview'), 200);
  assert.ok(overview.columns.every(({count}) => count === 0));

  await response(await f.request(f.admin, filterPath, 'DELETE'), 204);
  assert.deepEqual(await read(f.admin), []);
});
