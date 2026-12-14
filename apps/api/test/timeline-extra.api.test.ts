import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Board, Issue, IssueOptions, Sprint, TimelineSnapshot} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('Review: per-issue author grant reaches Timeline date controls', async t => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id;
  await rejected(await f.request(f.viewer, f.list, 'POST', {title:'Подтвердить накладную внешнего склада'}), 403, 'FORBIDDEN');
  const mine = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Выдать пропуск для утренней смены'}), 201);
  const another = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title:'Проверить реестр поставщиков'}), 201);
  await f.db.pool.query("UPDATE permission_rules SET principals=ARRAY['author'] WHERE action='issue.edit'");
  const timeline = await response<TimelineSnapshot>(await f.request(f.member, path + '/timeline'), 200);
  const mineAfter = await response<Issue>(await f.request(f.member, '/issues/' + mine.key, 'PATCH', {dueDate: '2027-05-11'}), 200);
  await rejected(await f.request(f.member, '/issues/' + another.key, 'PATCH', {dueDate: '2027-05-11'}), 403, 'FORBIDDEN');
  assert.deepEqual(timeline.items.map(row => row.id).sort(), [mine.id, another.id].sort());
  assert.equal(mineAfter.dueDate, '2027-05-11');
  assert.equal(timeline.items.find(row => row.id === mine.id)?.canEditDates, true);
  assert.equal(timeline.items.find(row => row.id === another.id)?.canEditDates, false);
});

test('Review: a sprint-scheduled issue keeps its dates when its sprint is outside the view', async t => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id;
  const board = await response<Board>(await f.request(f.admin, path + '/boards', 'POST', {name: 'План погрузки', kind:'scrum'}), 201);
  const boardPath = '/boards/' + board.id;
  const sprint = await response<Sprint>(await f.request(f.admin, boardPath + '/sprints', 'POST', {
    name:'Утренняя загрузка в январе', startDate:'2027-01-04', endDate:'2027-01-15',
  }), 201);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Распечатать складские этикетки', dueDate:'2027-02-17', extensions:{startDate:'2027-02-15'},
  }), 201);
  await response(await f.request(f.admin, boardPath + '/move', 'POST', {
    issueIds:[issue.id], sprintId:sprint.id, version:board.version,
  }), 200);
  const view = async (start:string, end:string) => {
    const page = await response<TimelineSnapshot>(await f.request(f.viewer, path + '/timeline?from=' + start + '&to=' + end),200);
    const row = page.items.find(item => item.id === issue.id)!;
    return {sprintId:row.sprintId, dates:row.sprintDates, laneInWindow:page.sprints.some(item => item.id === sprint.id)};
  };
  const jan = await view('2027-01-01','2027-01-31');
  const feb = await view('2027-02-01','2027-02-28');
  t.diagnostic(JSON.stringify({jan,feb}));
  assert.deepEqual(jan.dates, {startDate:'2027-01-04', endDate:'2027-01-15'});
  assert.deepEqual(feb, {...jan, laneInWindow:false});
});

test('Review: a done child of an open epic remains visible when hiding done parents', async t => {
  const f = await issueFixture(t);
  const options = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  const epic = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Открыть северную площадку', typeId: options.types.find(type => type.epic)!.id,
  }), 201);
  const task = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title:'Согласовать режим въезда грузовиков', parentId:epic.id,
  }), 201);
  await response(await f.request(f.member, '/issues/' + task.key, 'PATCH', {
    statusId:options.statuses.find(status => status.category === 'done')!.id,
  }), 200);
  const timeline = await response<TimelineSnapshot>(await f.request(f.viewer, '/projects/' + f.main.id + '/timeline?completed=false'),200);
  t.diagnostic(JSON.stringify({rows:timeline.items.map(r => r.key), expectedChild:task.key}));
  assert.equal(timeline.items.some(item => item.id === task.id), true);
});
