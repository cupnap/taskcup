import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test, {type TestContext} from 'node:test';
import type {CustomFieldDefinition, Issue, IssueHierarchySettings, IssueOptions, QueryIssue, TeamSummary} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

async function queryFixture(t: TestContext) {
  const f = await issueFixture(t);
  const search = (q: string, viewer = f.viewer, columns?: string, cursor?: string) =>
    f.request(viewer, '/query/search?' + new URLSearchParams({
      q, ...(columns && {columns}), ...(cursor && {cursor}), limit: '3',
    }));
  const list = async (q: string, viewer = f.viewer, columns?: string) =>
    (await response<{items: QueryIssue[]}>(await search(q,viewer,columns),200)).items;
  const suggest = (field: string, viewer = f.viewer) =>
    f.request(viewer, '/query/suggestions?' + new URLSearchParams({field}));
  const add = async (title: string, typeId?: string, assigneeId?: string) => {
    const {rows:[issue]} = await f.db.pool.query<Pick<Issue, 'id' | 'key' | 'typeId'>>(
      `WITH numbered AS (
         UPDATE issue_counters SET last_number=last_number+1 WHERE project_id=$1 RETURNING last_number
       )
       INSERT INTO issues(project_id,number,title,author_id,creator_id,type_id,status_id,priority_id,assignee_id)
       SELECT $1,n.last_number,$2,$3,$3,t.id,s.id,p.id,$5
       FROM numbered n JOIN issue_types t ON t.project_id=$1 AND coalesce(t.id=$4,t.is_default)
       JOIN issue_statuses s ON s.project_id=$1 AND s.is_default
       JOIN project_issue_priorities p ON p.project_id=$1 AND p.is_default
       RETURNING id,'SHIP-' || number AS key,type_id AS "typeId"`,
      [f.main.id,title,f.member.id,typeId ?? null,assigneeId ?? null],
    );
    return issue!;
  };
  return {...f,createPath:f.list,list,search,suggest,add};
}

test('hierarchyLevel search compares numeric levels, projects the level and follows configuration changes', async t => {
  const f = await queryFixture(t);
  const {types} = await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const epic = await f.add('Обновление пунктов выдачи', types.find(type => type.epic)!.id);
  const task = await f.add('Сверка заявок');
  assert.deepEqual((await f.list('hierarchyLevel >= 0 ORDER BY hierarchyLevel DESC', f.viewer, 'key,hierarchyLevel'))
    .map(issue => issue.values), [{key:epic.key,hierarchyLevel:1}, {key:task.key,hierarchyLevel:0}]);
  assert.deepEqual((await f.list('NOT (hierarchyLevel IN (-1, 1))')).map(item => item.key),[task.key]);
  for (const q of ['hierarchyLevel = 1.5','hierarchyLevel > 999999999999','hierarchyLevel IS EMPTY','hierarchyLevel WAS 0'])
    await rejected(await f.search(q),400,'TQL_INVALID');

  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const path = '/admin/issue-hierarchy';
  const current = await response<IssueHierarchySettings>(await f.request(f.admin,path),200);
  const assigned = types.find(type => type.id === task.typeId)!.catalogueId!;
  const levels = current.levels.map(level => ({...level,typeIds:level.typeIds.filter(id => id !== assigned)}));
  levels.push({name:'Инициатива',level:2,typeIds:[assigned]});
  await response(await f.request(f.admin,path,'PATCH',{version:current.version,levels}),200);
  assert.deepEqual((await f.list('hierarchyLevel = 2')).map(item => item.key),[task.key]);
  const suggestions = await response<{options: {value:string; label:string}[]}>(await f.suggest('hierarchyLevel'),200);
  assert.ok(suggestions.options.some(option => option.value === '2' && option.label.includes('Инициатива')));
});

test('Team queries preserve archived matches without exposing teams to guests or assignment pickers', async t => {
  const f = await queryFixture(t);
  const addTeam = (name: string) => f.request(f.member,'/teams','POST',{name}).then(result => response<TeamSummary>(result,201));
  const logistics = await addTeam('Ямская логистика');
  const returnTeam = await addTeam('Архив возвратов');
  const literalEmpty = await addTeam('EMPTY');
  const logisticsIssue = await f.add('Учесть срок доставки');
  const returnIssue = await f.add('Уточнить возвраты');
  const unassigned = await f.add('Обновить адрес выдачи');
  const literalEmptyIssue = await f.add('Сверить новое подразделение');
  await f.db.pool.query('UPDATE issues SET team_id=$2 WHERE id=$1', [logisticsIssue.id,logistics.id]);
  await f.db.pool.query('UPDATE issues SET team_id=$2 WHERE id=$1', [returnIssue.id,returnTeam.id]);
  await f.db.pool.query('UPDATE issues SET team_id=$2 WHERE id=$1', [literalEmptyIssue.id,literalEmpty.id]);
  const where = '"Team" IN ("' + logistics.name.toUpperCase() + '","' + returnTeam.id + '") ORDER BY Team ASC';
  assert.deepEqual((await f.list(where,f.viewer,'key,team')).map(item => item.values), [
    {key:returnIssue.key,team:returnTeam.name},{key:logisticsIssue.key,team:logistics.name},
  ]);
  assert.deepEqual((await f.list('team = EMPTY')).map(item => item.key),[unassigned.key]);
  assert.deepEqual((await f.list('team = "EMPTY"')).map(item => item.key),[literalEmptyIssue.key]);
  for (const q of [
    'team NOT IN ("' + logistics.id + '","EMPTY")', 'NOT (team = "' + logistics.id + '" OR team = "EMPTY")',
  ]) assert.deepEqual((await f.list(q)).map(item => item.key),[returnIssue.key]);
  const before = await response<{options:{value:string;label:string}[]}>(await f.suggest('team'),200);
  assert.ok(before.options.some(option => option.value === logistics.id && option.label === logistics.name));
  assert.deepEqual(await f.list('Team = "' + logistics.id + '"',f.outsider),[]);
  await rejected(await f.search('team > 1'),400,'TQL_INVALID');
  await rejected(await f.search('team WAS EMPTY'),400,'TQL_INVALID');
  await rejected(await f.search('team IN (currentUser())'),400,'TQL_INVALID');

  await f.db.pool.query('INSERT INTO policy_guests VALUES ($1,$2)', [f.viewer.id,f.main.id]);
  const guestColumns = await f.list('key = ' + logisticsIssue.key + ' ORDER BY Team', f.viewer, 'team');
  assert.deepEqual(guestColumns[0]?.values,{team:null});
  assert.deepEqual((await response<{values:string[]}>(await f.suggest('team'),200)).values,[]);
  for (const hidden of [logistics.id,logistics.name,randomUUID()])
    await rejected(await f.search('Team = "' + hidden + '"'),400,'TQL_INVALID');
  const csvQuery = new URLSearchParams({q:'key = ' + logisticsIssue.key,columns:'key,team,hierarchyLevel'});
  for (const [actor,name] of [[f.member,logistics.name], [f.viewer,'']] as const) {
    const csv = await f.request(actor,'/query/export?' + csvQuery);
    assert.equal(csv.status,200);
    assert.equal(await csv.text(),'Ключ задачи,Команда,Уровень иерархии\r\n' + logisticsIssue.key + ',' + name + ',0\r\n');
  }

  await response(await f.request(f.member,'/teams/' + logistics.id,'DELETE'),204);
  const formerName = '"' + logistics.name + '"';
  assert.deepEqual((await f.list('Team = "' + logistics.id.toUpperCase() + '"', f.member, 'key,team'))
    .map(item => item.values), [{key:logisticsIssue.key,team:null}]);
  assert.deepEqual((await f.list('Team = ' + formerName,f.member)).map(item => item.key),[logisticsIssue.key]);
  assert.deepEqual((await f.list('team = EMPTY',f.member)).map(item => item.key),[unassigned.key]);
  assert.deepEqual((await f.list('team IS NOT EMPTY',f.member)).map(item => item.key).sort(),
    [logisticsIssue.key,returnIssue.key,literalEmptyIssue.key].sort());
  for (const q of [
    'team != "' + returnTeam.id + '"', 'NOT (team IN ("' + returnTeam.id + '"))',
  ]) assert.deepEqual((await f.list(q,f.member)).map(item => item.key).sort(),[logisticsIssue.key,literalEmptyIssue.key].sort());
  await rejected(await f.search('Team = "' + logistics.id + '"'),400,'TQL_INVALID');
  await rejected(await f.request(f.member,f.createPath,'POST',{
    title:'Проверить доступные смены', extensions:{team:logistics.id},
  }),404,'NOT_FOUND');
  const after = await response<{options:{value:string;label:string}[]}>(await f.suggest('team',f.member),200);
  assert.ok(!after.options.some(option => option.value === logistics.id));

  const replacement = await addTeam(logistics.name);
  await response(await f.request(f.member,'/issues/' + unassigned.key,'PATCH',{
    extensions:{team:replacement.id},
  }),200);
  assert.deepEqual((await f.list('team = ' + formerName,f.member)).map(item => item.key).sort(),
    [logisticsIssue.key,unassigned.key].sort());
  await response(await f.request(f.member,'/teams/' + replacement.id,'PATCH',{name:'Диспетчеры первой линии'}),200);
  assert.deepEqual((await f.list('team = ' + formerName,f.member)).map(item => item.key),[logisticsIssue.key]);
  assert.deepEqual((await f.list('team IN ("' + logistics.id + '","' + replacement.id + '")',f.member))
    .map(item => item.key).sort(),[logisticsIssue.key,unassigned.key].sort());
});

test('membersOf uses live team membership for user fields without revealing teams to guests', async t => {
  const f = await queryFixture(t);
  const team = await response<TeamSummary>(await f.request(f.member,'/teams','POST',{name:'Смена приёмки'}),201);
  const issue = await f.add('Проверить приёмку',undefined,f.member.id);
  const membersOf = 'membersOf("id:' + team.id + '")';
  await f.db.pool.query('INSERT INTO issue_votes(issue_id,user_id) VALUES($1,$2)', [issue.id,f.member.id]);
  await f.db.pool.query('INSERT INTO issue_watchers(issue_id,user_id) VALUES($1,$2)', [issue.id,f.member.id]);
  const fields: string[] = ['assignee','reporter','creator','voter','watcher'];
  const projectFields = '/projects/' + f.main.id + '/custom-fields';
  for (const kind of ['user','users'] as const) {
    const person = await response<CustomFieldDefinition>(await f.request(f.admin,projectFields,'POST',{
      name: kind === 'user' ? 'Проверяющий накладную' : 'Исполнители смены', kind,
    }),201);
    const assignment = kind === 'user' ? f.member.id : [f.member.id,f.admin.id];
    await response(await f.request(f.member,'/issues/' + issue.key,'PATCH',{
      extensions:{customFields:{[person.id]:assignment}},
    }),200);
    fields.push('cf[' + person.id + ']');
  }
  for (const field of fields)
    assert.deepEqual((await f.list(field + ' IN ' + membersOf)).map(item => item.key),[issue.key]);

  const other = await f.add('Сверить карточку терминала',undefined,f.admin.id);
  assert.deepEqual((await f.list('assignee NOT IN ' + membersOf)).map(item => item.key),[other.key]);
  await response(await f.request(f.member,'/teams/' + team.id + '/members/' + f.admin.id,'PUT'),200);
  assert.deepEqual(await f.list('assignee NOT IN ' + membersOf),[]);
  const {rows:[group]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO permission_groups(name) VALUES('Дежурные Курьеры') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2),($1,$3)',
    [group!.id,f.viewer.id,f.admin.id]);
  assert.deepEqual((await f.list('assignee IN membersOf("Дежурные Курьеры")')).map(item => item.key),[other.key]);
  await f.db.pool.query('INSERT INTO policy_guests VALUES ($1,$2)', [f.viewer.id,f.main.id]);
  assert.deepEqual(await f.list('assignee IN ' + membersOf),[]);
  await response(await f.request(f.member,'/teams/' + team.id,'DELETE'),204);
  assert.deepEqual(await f.list('reporter IN ' + membersOf,f.member),[]);
});
