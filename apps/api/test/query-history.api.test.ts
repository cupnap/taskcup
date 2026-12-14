import assert from 'node:assert/strict';
import test from 'node:test';
import type {Issue, WorkflowState} from '@taskcup/shared';
import {AccessService} from '../src/core';
import {visibleIssues} from '../src/modules/issues';
import {compileTql} from '../src/modules/query/compiler';
import {issueFixture,rejected,response} from './issues-fixture';

test('WAS finds initial, unchanged and historical assignments under the same issue visibility', async t => {
  const f = await issueFixture(t);
  const actor = {id:f.viewer.id, sysadmin:false, sessionId:''};
  for (const title of ['Нет записей истории','Передана в следующую смену','Принята после создания','Без исполнителя']) {
    const assigned = title.startsWith('Нет') || title.startsWith('Передана');
    const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{
      title,assigneeId:assigned ? f.member.id : null,
    }),201);
    if (title.startsWith('Передана') || title.startsWith('Принята'))
      await response(await f.request(f.admin,'/issues/'+issue.key,'PATCH',{
        assigneeId:assigned ? f.admin.id : f.member.id,
      }),200);
  }
  for (const value of ['"Ведущий Карандашей"', f.member.id]) {
    const q = 'assignee WAS '+value+' ORDER BY rank';
    const plan = compileTql(q,visibleIssues(f.app.get(AccessService),actor),actor.id);
    const items = await f.db.pool.query('SELECT key FROM ('+plan.sql+') q ORDER BY sort0',plan.values);
    assert.deepEqual(items.rows.map(row=>row.key),['SHIP-1','SHIP-2','SHIP-3']);
    const complement = await response<{items:{key:string}[]}>(await f.request(f.viewer,'/query/search?'+
      new URLSearchParams({q:'NOT (assignee WAS '+value+')'})),200);
    assert.deepEqual(complement.items.map(({key})=>key),['SHIP-4']);
  }
});

test('status history accepts previous and retired names, rejects unknown names and preserves current equality', async (t) => {
  const f = await issueFixture(t);
  const route = '/projects/' + f.main.id + '/workflow';
  const initial = await response<WorkflowState>(await f.request(f.admin, route), 200);
  const [todo, working] = initial.live.statuses;
  const unrelated = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Поставить рейс в очередь'}), 201);
  const affected = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Отметить груз на ручной проверке'}), 201);
  await response(await f.request(f.member, '/issues/' + affected.key, 'PATCH', {statusId: working!.id}), 200);
  const unrelatedBefore = unrelated.statusId;

  const publish = async (version: number, scheme: WorkflowState['live'], moves?: Record<string, string>) => {
    const draft = await response<WorkflowState>(await f.request(f.admin, route + '/draft', 'PUT', {version, scheme}), 200);
    return response<WorkflowState>(await f.request(f.admin, route + '/publish', 'POST', {version: draft.version, moves}), 200);
  };
  const renamed = structuredClone(initial.live);
  const oldName = working!.name;
  const newName = 'Ручная проверка · зона отгрузки';
  renamed.statuses.find(({id}) => id === working!.id)!.name = newName;
  const current = await publish(initial.version, renamed);

  const search = (q: string) => f.request(f.viewer, '/query/search?' + new URLSearchParams({q}));
  const keys = async (q: string) => (await response<{items: Issue[]}>(await search(q), 200)).items.map(({key}) => key);
  assert.deepEqual(await keys('status WAS ' + JSON.stringify(oldName)), [affected.key]);
  assert.deepEqual(await keys('status = ' + JSON.stringify(newName)), [affected.key]);
  await rejected(await search('status = ' + JSON.stringify(oldName)), 400, 'TQL_INVALID');

  current.live.statuses = current.live.statuses.filter(({id}) => id !== working!.id);
  for (const flow of current.live.workflows) {
    flow.statusIds = flow.statusIds.filter(id => id !== working!.id);
    flow.transitions = flow.transitions.filter(({from, to}) => from !== working!.id && to !== working!.id);
  }
  await publish(current.version, current.live, {[working!.id]: todo!.id});
  for (const name of [oldName, newName, working!.id]) {
    const literal = JSON.stringify(name);
    assert.deepEqual(await keys('status WAS ' + literal), [affected.key]);
    assert.deepEqual(await keys('status CHANGED FROM ' + literal + ' TO ' + JSON.stringify(todo!.name)), [affected.key]);
    assert.deepEqual(await keys('status CHANGED TO ' + literal), [affected.key]);
  }
  assert.equal((await response<Issue>(await f.request(f.viewer, '/issues/' + unrelated.key), 200)).statusId, unrelatedBefore);
  await rejected(await search('status WAS "Никогда не существовавшее состояние"'), 400, 'TQL_INVALID');
  await rejected(await search('status CHANGED FROM "Неизвестный этап"'), 400, 'TQL_INVALID');
  await rejected(await search('status CHANGED TO'), 400, 'TQL_INVALID');
});
