import assert from 'node:assert/strict';
import test from 'node:test';
import type {Actor, Issue, IssueOptions, WorkflowState} from '@taskcup/shared';
import {AccessService} from '../src/core';
import {issueFixture, rejected, response, type IssueTestUser} from './issues-fixture';

function search(f: Awaited<ReturnType<typeof issueFixture>>, actor: IssueTestUser, q: string) {
  return f.request(actor, '/query/search?' + new URLSearchParams({q}));
}
async function keys(f: Awaited<ReturnType<typeof issueFixture>>, actor: IssueTestUser, q: string) {
  return (await response<{items: Issue[]}>(await search(f, actor, q), 200)).items.map(issue => issue.key);
}

test('TQL filters and orders decimal story points, hierarchy levels and readable parents', async t => {
  const f = await issueFixture(t);
  const options = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const parent = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Перенос холодного склада', typeId: options.types.find(type => type.epic)!.id,
  }), 201);
  const child = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Инвентаризация холодильного оборудования', parentId: parent.id, extensions: {storyPoints: 3.5},
  }), 201);
  assert.deepEqual(await keys(f, f.viewer, 'hierarchyLevel IN (0, 1) ORDER BY hierarchyLevel ASC'), [child.key, parent.key]);
  assert.deepEqual(await keys(f, f.viewer, 'storyPoints >= 3.5 ORDER BY storyPoints DESC'), [child.key]);
  assert.deepEqual(await keys(f, f.viewer, 'parentSpace = SHIP ORDER BY parentProject'), [child.key]);
  assert.deepEqual(await keys(f, f.viewer, 'parent = ' + parent.key), [child.key]);
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Переезд склада', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + parent.key + '/security', 'PUT', {levelId: level.id}), 204);
  assert.deepEqual(await keys(f, f.viewer, 'parentSpace = SHIP'), []);
  assert.deepEqual(await keys(f, f.viewer, 'parentSpace IS EMPTY'), [child.key]);
  assert.deepEqual(await keys(f, f.admin, 'level = "Переезд склада" ORDER BY securityLevel'), [parent.key]);
  assert.deepEqual(await keys(f, f.viewer, 'securityLevel IS NOT EMPTY'), []);
  const hidden = await search(f, f.viewer, 'level = ' + level.id);
  const missing = await search(f, f.viewer, 'level = 0888829f-bacc-4492-809a-a54dfc744410');
  assert.equal(hidden.status, missing.status);
  assert.ok([200, 400].includes(hidden.status));
  await rejected(await search(f, f.viewer, 'storyPoints > "не число"'), 400, 'TQL_INVALID');
  await rejected(await search(f, f.viewer, 'hierarchyLevel = 1.25'), 400, 'TQL_INVALID');
  await f.db.pool.query(`INSERT INTO issue_attachments(id,issue_id,author_id,name,content_type,size,preview)
    VALUES(gen_random_uuid(),$1,$2,'Акт осмотра.pdf','application/pdf',24561,false),
      (gen_random_uuid(),$3,$2,'Записи о наладке.pdf','application/pdf',14057,false)`, [parent.id,f.admin.id,child.id]);
  assert.deepEqual(await keys(f, f.viewer, 'attachments IS NOT EMPTY ORDER BY attachments'), [child.key]);
  assert.deepEqual(await keys(f, f.admin, 'attachments IS NOT EMPTY ORDER BY rank'), [parent.key,child.key]);
  await f.db.pool.query('DELETE FROM issue_attachments WHERE issue_id=$1', [child.id]);
  assert.deepEqual(await keys(f, f.viewer, 'attachments IS EMPTY'), [child.key]);
  await rejected(await search(f, f.viewer, 'attachments > 0'), 400, 'TQL_INVALID');
});

test('statusCategoryChangedDate follows category transitions and ignores moves within a category', async t => {
  const f = await issueFixture(t);
  const route = '/projects/' + f.main.id + '/workflow';
  const state = await response<WorkflowState>(await f.request(f.admin, route), 200);
  const [todo, working] = state.live.statuses;
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Проверка накладной'}), 201);
  await f.db.pool.query("UPDATE issues SET created_at='2024-10-05T08:00:00Z' WHERE id=$1", [issue.id]);
  assert.deepEqual(await keys(f, f.viewer, 'statusCategoryChangedDate < "2025-01-01"'), [issue.key]);
  const workingCopy = { ...working!, id: '0888829f-bacc-4492-809a-a54dfc744411', name: 'На сверке' };
  state.live.statuses.push(workingCopy);
  for (const flow of state.live.workflows) {
    flow.statusIds.push(workingCopy.id);
    flow.transitions.push({name: 'Начать сверку', from: working!.id, to: workingCopy.id});
  }
  const draft = await response<WorkflowState>(await f.request(f.admin, route + '/draft', 'PUT', {version: state.version, scheme: state.live}), 200);
  await response(await f.request(f.admin, route + '/publish', 'POST', {version: draft.version}), 200);
  assert.equal(issue.statusId, todo!.id);
  await response(await f.request(f.admin, '/issues/' + issue.key, 'PATCH', {statusId: working!.id}), 200);
  assert.deepEqual(await keys(f, f.viewer, 'statusCategoryChangedDate >= startOfDay() ORDER BY statusCategoryChangedDate'), [issue.key]);
  await f.db.pool.query("UPDATE issues SET status_category_changed_at='2024-12-15T08:00:00Z' WHERE id=$1", [issue.id]);
  await response(await f.request(f.admin, '/issues/' + issue.key, 'PATCH', {statusId: workingCopy.id}), 200);
  assert.deepEqual(await keys(f, f.viewer, 'statusCategoryChangedDate < "2025-01-01"'), [issue.key]);
  const current = await response<WorkflowState>(await f.request(f.admin, route), 200);
  current.live.statuses.find(({id}) => id === workingCopy.id)!.category = 'done';
  const revised = await response<WorkflowState>(await f.request(f.admin, route + '/draft', 'PUT',
    {version:current.version,scheme:current.live}), 200);
  await response(await f.request(f.admin, route + '/publish', 'POST', {version:revised.version}), 200);
  assert.deepEqual(await keys(f, f.viewer, 'statusCategoryChangedDate >= startOfDay() AND statusCategory = done'), [issue.key]);
});

test('TQL calendar offsets and login ranges use the active session and the profile time zone', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Первая накладная года'}), 201);
  await response(await f.request(f.viewer, '/profile', 'PATCH', {
    name: 'Единый Переплётчик', theme: 'system', language: 'ru', timeZone: 'Europe/Athens',
  }), 200);
  await f.db.pool.query(`UPDATE issues SET created_at=(date_trunc('year',now() AT TIME ZONE 'Europe/Athens')
    + interval '1 month 2 days') AT TIME ZONE 'Europe/Athens' WHERE id=$1`, [issue.id]);
  assert.deepEqual(await keys(f, f.viewer, 'created >= startOfYear("+1M") AND created <= endOfYear("+0")'), [issue.key]);
  assert.deepEqual(await keys(f, f.viewer, 'created < startOfMonth("+99") AND created >= startOfWeek("-99w")'), [issue.key]);
  await f.db.pool.query("UPDATE issues SET created_at=now()-interval '2 hours' WHERE id=$1", [issue.id]);
  await f.db.pool.query(`UPDATE sessions s SET created_at=i.created_at+interval '1 hour',
    previous_login_at=i.created_at-interval '1 hour' FROM issues i WHERE i.id=$1 AND s.user_id=$2`, [issue.id,f.viewer.id]);
  assert.deepEqual(await keys(f, f.viewer, 'created >= lastLogin() AND created < currentLogin()'), [issue.key]);
  assert.deepEqual(await keys(f, f.viewer, 'created >= currentLogin()'), []);
  await rejected(await search(f, f.viewer, 'created > startOfYear("200y", "3d")'), 400, 'TQL_INVALID');
  await rejected(await search(f, f.viewer, 'created > endOfMonth("+-4w")'), 400, 'TQL_INVALID');
  await rejected(await search(f, f.viewer, 'created > currentLogin("Другой пользователь")'), 400, 'TQL_INVALID');
  await rejected(await search(f, f.viewer, 'created > startOfYear("-99999y")'), 400, 'TQL_INVALID');
  await rejected(await search(f, f.viewer, 'created > endOfMonth("-99999M")'), 400, 'TQL_INVALID');
});

test('TQL history predicates combine actor, date ranges and status changes on the same event', async t => {
  const f = await issueFixture(t);
  const options = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const [todo, working] = options.statuses;
  const create = async (title: string) => response<Issue>(await f.request(f.admin, f.list, 'POST', {title}), 201);
  const issue = await create('Просрочен пропуск водителя');
  const other = await create('Нужны сведения о пломбах');
  for (const [row, actor, time] of [[issue, f.member, '2025-10-23T09:00:00Z'], [other, f.admin, '2025-10-24T09:00:00Z']] as const) {
    await response(await f.request(actor, '/issues/' + row.key, 'PATCH', {statusId: working!.id}), 200);
    await f.db.pool.query("UPDATE issue_history SET created_at=$2 WHERE issue_id=$1 AND field='statusId'", [row.id,time]);
  }
  const status = JSON.stringify(working!.name);
  assert.deepEqual(await keys(f, f.viewer, 'status WAS ' + status + ' ON "2025-10-23" BY ' + f.member.id), [issue.key]);
  assert.deepEqual(await keys(f, f.viewer, 'status WAS ' + status + ' DURING ("2025/10/23","2025-10-24") ORDER BY rank'), [issue.key, other.key]);
  assert.deepEqual(await keys(f, f.viewer, 'status CHANGED TO ' + status + ' FROM ' + todo!.id +
    ' AFTER "2025-10-22" BEFORE "2025-10-25" BY "Ведущий Карандашей"'), [issue.key]);
  assert.deepEqual(await keys(f, f.viewer, 'status WAS NOT ' + status + ' ON "2025-10-24" ORDER BY rank'), [issue.key]);
  await response(await f.request(f.admin, '/issues/' + issue.key, 'PATCH', {assigneeId:f.member.id}), 200);
  assert.deepEqual(await keys(f, f.viewer, 'assignee CHANGED FROM EMPTY TO "Ведущий Карандашей" BY "Архивариус Декораций"'), [issue.key]);
  await rejected(await search(f, f.viewer, 'status WAS ' + status + ' DURING ("2025-10-23")'), 400, 'TQL_INVALID');
  await rejected(await search(f, f.viewer, 'status CHANGED ON "2025-10-23" ON "2025-10-24"'), 400, 'TQL_INVALID');
});

test('TQL project, type, linked-issue and contributor functions preserve issue and peer visibility', async t => {
  const f = await issueFixture(t);
  const external = await f.project('DEPOT', f.outsider);
  const options = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const create = async (title: string, extra: Record<string, unknown> = {}) =>
    response<Issue>(await f.request(f.admin, f.list, 'POST', {title, ...extra}), 201);
  const primary = await create('Проверить температуру контейнера', {assigneeId: f.member.id});
  const subtask = await create('Запросить показания у водителя', {typeId: options.types.find(type => type.subtask)!.id, parentId: primary.id});
  const hidden = await response<Issue>(await f.request(f.outsider, '/projects/' + external.id + '/issues', 'POST', {
    title: 'Проверить повреждение груза',
  }), 201);
  await f.db.pool.query('INSERT INTO issue_links(source_id,target_id,kind) VALUES($1,$2,\'blocks\'),($1,$3,\'blocks\')', [primary.id,subtask.id,hidden.id]);
  assert.deepEqual(await keys(f, f.viewer, 'project IN projectsLeadByUser("Архивариус Декораций") ORDER BY rank'), [primary.key, subtask.key]);
  assert.deepEqual(await keys(f, f.viewer, 'project = "Платформа доставки SHIP" ORDER BY rank'), [primary.key, subtask.key]);
  assert.deepEqual(await keys(f, f.viewer, 'project IN projectsWhereUserHasRole(viewer) AND type IN standardIssueTypes()'), [primary.key]);
  assert.deepEqual(await keys(f, f.viewer, 'project IN projectsWhereUserHasPermission("Browse Projects") AND type IN subTaskIssueTypes()'), [subtask.key]);
  assert.deepEqual(await keys(f, f.viewer, 'key IN linkedIssues(' + primary.key + ', "blocks")'), [subtask.key]);
  assert.deepEqual(await keys(f, f.viewer, 'space = SHIP AND workItemKey IN linkedWorkItems(' +
    primary.key.toLowerCase() + ', "blocks")'), [subtask.key]);
  assert.deepEqual(await keys(f, f.viewer, 'issue IN linkedWorkItems(' + hidden.key + ')'), []);
  assert.deepEqual(await keys(f, f.viewer, 'issue IN linkedWorkItems(DEPOT-999) AND project = SHIP'), []);
  assert.deepEqual(await keys(f, f.viewer, 'key IN updatedBy("Архивариус Декораций") ORDER BY rank'), [primary.key, subtask.key]);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [f.member.id]);
  assert.deepEqual(await keys(f, f.viewer, 'assignee IN inactiveUsers()'), [primary.key]);
  assert.deepEqual(await keys(f, f.outsider, 'key IN linkedIssues(' + primary.key + ')'), []);
  await rejected(await search(f, f.viewer, 'project IN projectsWhereUserHasPermission("unknown")'), 400, 'TQL_INVALID');
  await rejected(await search(f, f.viewer, 'key IN updatedBy("Архивариус Декораций", "нет даты")'), 400, 'TQL_INVALID');
});

test('updatedBy indexes comment creation, the latest edit and deletion transactionally', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title:'Сверка накладной'}), 201);
  const path = '/issues/' + issue.key + '/comments';
  const {id, version} = await response<{id:string; version:number}>(await f.request(f.member, path, 'POST', {body:'Накладная получена'}), 201);
  const memberToday = 'key IN updatedBy("' + f.member.id + '","-1d")';
  assert.deepEqual(await keys(f,f.viewer,memberToday), [issue.key]);
  await f.db.pool.query("UPDATE query_comment_activity SET created_at=now()-interval '2 days' WHERE comment_id=$1", [id]);
  assert.deepEqual(await keys(f,f.viewer,memberToday), []);
  await response(await f.request(f.member,path+'/'+id,'PATCH',{body:'Накладная получена и проверена',version}),200);
  assert.deepEqual(await keys(f,f.viewer,memberToday), [issue.key]);
  await response(await f.request(f.admin,path+'/'+id,'PATCH',{body:'Накладная закрыта',version:version+1}),200);
  assert.deepEqual(await keys(f,f.viewer,memberToday), []);
  await response(await f.request(f.member,path+'/'+id,'DELETE',{}),204);
  assert.deepEqual(await keys(f,f.viewer,memberToday), [issue.key]);
  assert.deepEqual(await keys(f,f.outsider,memberToday), []);
});

test('peer exclusions agree with issue visibility for individual grants, protected issues and deleted peers', async t => {
  const f = await issueFixture(t);
  const create = async (actor: IssueTestUser, title: string, assigneeId?: string) =>
    response<Issue>(await f.request(actor,f.list,'POST',{title,assigneeId}),201);
  const authored = await create(f.member,'Сверить документы грузоотправителя');
  const assigned = await create(f.admin,'Получить квитанцию у диспетчера',f.member.id);
  const protectedIssue = await create(f.member,'Претензия по личному договору');
  const deleted = await create(f.member,'Дубликат акта на отгрузку');
  const unassigned = await create(f.admin,'Составить реестр транспорта');
  await response(await f.request(f.admin,'/issues/'+deleted.key,'DELETE'),204);
  const level = await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{
    name:'Закрытая переписка',principals:['role:admin'],
  }),201);
  await response(await f.request(f.admin,'/issues/'+protectedIssue.key+'/security','PUT',{levelId:level.id}),204);
  await f.db.pool.query(`UPDATE permission_rules SET principals=ARRAY['role:admin','author','assignee']
    WHERE action='issue.view' AND scheme_id=(SELECT permission_scheme_id FROM projects WHERE id=$1)`,[f.main.id]);
  const access = f.app.get(AccessService);
  const read = async (scope: {sql:string;values:unknown[]}) =>
    (await f.db.pool.query<{id:string}>('SELECT id FROM ('+scope.sql+') s ORDER BY id',scope.values)).rows.map(({id})=>id);
  const actor = {id:f.member.id,sysadmin:false,sessionId:''};
  assert.deepEqual(await read(access.visibleIssues(actor)),[assigned.id,authored.id].sort());
  assert.deepEqual(await read(access.unreadableLinkedIssues(actor)!),[deleted.id,protectedIssue.id,unassigned.id].sort());
  const plugin: Actor = {...actor,token:{id:actor.id,scopes:['read'],serviceAccount:false,pluginProjectIds:[]}};
  assert.deepEqual(await read(access.visibleIssues(plugin)),[]);
  assert.deepEqual(await read(access.unreadableLinkedIssues(plugin)!),[assigned.id,authored.id,deleted.id,protectedIssue.id,unassigned.id].sort());
});
