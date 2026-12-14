import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {supportedLocales, type Board, type Issue, type Page, type Project, type WorkflowState} from '@taskcup/shared';
import {presetWorkflow, projectPresets} from '../src/modules/projects/templates-presets';
import {issueFixture, rejected, response} from './issues-fixture';

async function setup(t: Parameters<typeof issueFixture>[0]) {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=ANY($1::uuid[])', [[f.admin.id, f.outsider.id]]);
  const create = (key:string, extra:object) => f.request(f.admin, '/projects', 'POST', {key,name:'Управление поставками '+key,...extra});
  return {...f, create};
}

test('built-in template status names are distinct in every language', () => {
  for (const language of supportedLocales) {
    for (const [id, preset] of Object.entries(projectPresets)) {
      const {statuses} = presetWorkflow(preset, language, id);
      assert.equal(new Set(statuses.map(status => status.name.toLocaleLowerCase(language))).size, statuses.length,
        language + ' ' + id);
    }
  }
});

test('built-in templates provision distinct board, work types and workflow settings', async t => {
  const f = await setup(t);
  await response(await f.request(f.admin, '/profile', 'PATCH', {language:'ru'}), 200);
  const available = await response<Page<{id:string}>>(await f.request(f.admin,'/projects/templates?limit=100'),200);
  assert.ok(available.items.some(item=>item.id==='scrum'));
  assert.ok(available.items.some(item=>item.id==='document-approval'));
  await rejected(await f.request(f.member,'/projects/templates'),403,'FORBIDDEN');
  await rejected(await f.create('BAD',{templateId:'unknown-template'}),400,'INVALID_INPUT');
  const kanban = await response<Project>(await f.create('LINE',{templateId:'kanban',management:'team'}),201);
  const bugs = await response<Project>(await f.create('FIX',{templateId:'bug-tracking'}),201);
  const approval = await response<Project>(await f.create('AUD',{templateId:'document-approval'}),201);
  assert.equal(kanban.management,'team');
  assert.equal(approval.type,'business');
  const {rows:boards} = await f.db.pool.query<{kind:string;project_id:string}>(
    'SELECT kind,project_id FROM boards WHERE project_id=ANY($1::uuid[])',[[kanban.id,bugs.id,approval.id]]);
  assert.ok(boards.some(board=>board.project_id===kanban.id && board.kind==='kanban'));
  const opts = await response<{types:{name:string;isDefault?:boolean}[]}>(await f.request(f.admin,`/projects/${bugs.id}/issue-options`),200);
  assert.equal(opts.types.find(type=>type.isDefault)?.name,'Баг');
  const workflow = await response<WorkflowState>(await f.request(f.admin,`/projects/${approval.id}/workflow`),200);
  assert.ok(workflow.live.statuses.some(status=>status.category==='in_progress' && status.name!=='В работе'));
});

test('a project template carries a custom board title and keeps its stock columns localized', async t => {
  const f = await setup(t);
  const source = await response<Project>(await f.create('PORT', {}), 201);
  async function boardDetails(project: Project) {
    const {items: [board]} = await response<Page<Board>>(await f.request(f.admin, `/projects/${project.id}/boards`), 200);
    return response<Board>(await f.request(f.admin, '/boards/' + board!.id), 200);
  }
  const board = await boardDetails(source);
  const title = 'Диспетчерская Северного терминала';
  await response(await f.request(f.admin, '/boards/' + board.id, 'PATCH', {
    name:title, version:board.version, swimlanes:board.swimlanes, columns:board.columns,
  }), 200);
  const {id} = await response<{id:string}>(await f.request(f.admin,'/projects/templates','POST', {
    name:'Подготовка груза', sourceProjectId:source.id,
  }), 201);
  await response(await f.request(f.admin, '/profile', 'PATCH', {
    name:'Lea Schmidt', language:'de', theme:'dark',
  }), 200);
  const clone = await response<Project>(await f.create('DOCK', {templateId:id}), 201);
  const copied = await boardDetails(clone);
  assert.equal(copied.name, title);
  assert.deepEqual(copied.columns.map(column => column.name), ['Zu erledigen', 'In Bearbeitung', 'Erledigt']);
});

test('custom templates snapshot local configuration and keep source issues, people and edits separate', async t => {
  const f = await setup(t);
  const source = await response<Project>(await f.create('SOURCE',{templateId:'scrum',management:'team'}),201);
  const prefix = `/projects/${source.id}`;
  await response<Issue>(await f.request(f.admin,prefix+'/issues','POST',{title:'Закрытый контрольный лист'}),201);
  await response(await f.request(f.admin,prefix+'/custom-fields','POST',{name:'Код участка',kind:'text'}),201);
  await f.db.pool.query(`UPDATE board_columns c SET name='Проверка участка',wip_limit=7 FROM boards b
    WHERE b.project_id=$1 AND b.id=c.board_id AND c.position=1`,[source.id]);
  await rejected(await f.request(f.outsider,'/projects/templates','POST',{name:'Нет доступа',sourceProjectId:source.id}),404,'NOT_FOUND');
  await rejected(await f.request(f.admin,'/projects/templates','POST',{name:'Неверный',sourceProjectId:randomUUID()}),404,'NOT_FOUND');
  const {id} = await response<{id:string}>(await f.request(f.admin,'/projects/templates','POST',{name:'Приёмка парохода',sourceProjectId:source.id}),201);
  await rejected(await f.request(f.admin,'/projects/templates','POST',{name:'ПРИЁМКА ПАРОХОДА',sourceProjectId:source.id}),409,'CONFLICT');
  await response(await f.request(f.admin,prefix+'/custom-fields','POST',{name:'Добавлено после записи',kind:'text'}),201);
  const clone = await response<Project>(await f.create('CLONE',{templateId:id}),201);
  assert.equal(clone.management,'team');
  const fields = await response<Page<{name:string}>>(await f.request(f.admin,`/projects/${clone.id}/custom-fields`),200);
  assert.ok(fields.items.some(field=>field.name==='Код участка'));
  assert.ok(!fields.items.some(field=>field.name==='Добавлено после записи'));
  const {rows:[column]}=await f.db.pool.query<{name:string;wip_limit:number}>(`SELECT c.name,c.wip_limit FROM board_columns c
    JOIN boards b ON b.id=c.board_id WHERE b.project_id=$1 AND c.position=1`,[clone.id]);
  assert.deepEqual(column,{name:'Проверка участка',wip_limit:7});
  const issues = await response<Page<Issue>>(await f.request(f.admin,`/projects/${clone.id}/issues`),200);
  assert.deepEqual(issues.items,[]);
  assert.equal((await f.request(f.admin,`/projects/templates/${id}`,'DELETE')).status,204);
  await rejected(await f.create('GONE',{templateId:id}),404,'NOT_FOUND');
  const {rows:changes} = await f.db.pool.query<{operation:string}>(`SELECT payload->>'operation' AS operation FROM outbox_events
    WHERE type='projects.template.changed' AND payload->>'templateId'=$1`,[id]);
  assert.deepEqual(changes.map(change=>change.operation).sort(),['created','deleted']);
});

test('shared configuration keeps scheme identity across company projects and isolates team projects', async t => {
  const f = await setup(t);
  const source = await response<Project>(await f.create('SOURCE',{templateId:'kanban'}),201);
  await rejected(await f.request(f.outsider,'/projects','POST',{key:'HIDDEN',name:'Скрытый образец',shareConfigurationFrom:source.id}),404,'NOT_FOUND');
  const clone = await response<Project>(await f.create('COPY',{shareConfigurationFrom:source.id}),201);
  const team = await response<Project>(await f.create('TEAM',{management:'team'}),201);
  await rejected(await f.create('WRONG',{shareConfigurationFrom:team.id}),409,'CONFLICT');
  const {rows} = await f.db.pool.query<{id:string;permission:string;types:string;workflow:string|null}>(`SELECT p.id,p.permission_scheme_id AS permission,
    i.type_scheme_id AS types,w.shared_scheme_id AS workflow FROM projects p JOIN issue_config_projects i ON i.project_id=p.id
    JOIN workflow_schemes w ON w.project_id=p.id WHERE p.id=ANY($1::uuid[])`,[[source.id,clone.id,team.id]]);
  const sourceConfig=rows.find(row=>row.id===source.id)!;
  const targetConfig=rows.find(row=>row.id===clone.id)!;
  const teamConfig=rows.find(row=>row.id===team.id)!;
  assert.equal(sourceConfig.permission,targetConfig.permission);
  assert.equal(sourceConfig.types,targetConfig.types);
  assert.ok(sourceConfig.workflow);
  assert.equal(sourceConfig.workflow,targetConfig.workflow);
  assert.notEqual(teamConfig.permission,targetConfig.permission);
  assert.notEqual(teamConfig.types,targetConfig.types);
  assert.equal(teamConfig.workflow,null);
  const association = await response<{mode:string}>(await f.request(f.admin,`/projects/${team.id}/workflow/scheme`),200);
  assert.equal(association.mode,'team-managed');
  await rejected(await f.request(f.admin,`/projects/${team.id}/workflow/scheme`,'PUT',{schemeId:sourceConfig.workflow}),409,'CONFLICT');
  await rejected(await f.request(f.admin,`/projects/${team.id}/permissions`,'PUT',{schemeId:sourceConfig.permission}),409,'CONFLICT');
  await rejected(await f.request(f.admin,`/projects/${clone.id}/permissions`,'PUT',{schemeId:teamConfig.permission}),404,'NOT_FOUND');
});

test('team administrators manage their own work types without exposing them through the site catalogue', async t => {
  const f = await setup(t);
  const team = await response<Project>(await f.create('OWN',{management:'team'}),201);
  const company = await response<Project>(await f.create('CM',{management:'company'}),201);
  await f.db.pool.query('UPDATE users SET sysadmin=false WHERE id=$1',[f.admin.id]);
  const types = `/projects/${team.id}/work-types`;
  await rejected(await f.request(f.outsider,types),404,'NOT_FOUND');
  await rejected(await f.request(f.admin,types,'POST',{name:'',level:'standard'}),400,'INVALID_INPUT');
  const type = await response<{id:string}>(await f.request(f.admin,types,'POST',{name:'Заявка диспетчера',level:'standard'}),201);
  const issue = await response<Issue>(await f.request(f.admin,`/projects/${team.id}/issues`,'POST',{title:'Направить новый реестр',typeId:type.id}),201);
  assert.equal(issue.type.name,'Заявка диспетчера');
  await rejected(await f.request(f.admin,`/projects/${company.id}/issues`,'POST',{title:'Проверка изоляции',typeId:type.id}),404,'NOT_FOUND');
  const all = await response<Page<{id:string}>>(await f.request(f.outsider,'/admin/issue-config/types?limit=100'),200);
  assert.ok(!all.items.some(item=>item.id===type.id));
  await rejected(await f.request(f.admin,types+'/'+type.id,'DELETE'),409,'ISSUE_CONFIG_REPLACEMENT_REQUIRED');
});

test('template metadata edits restrict both discovery and creation to approved users and effective group members', async t => {
  const original = process.env.PROJECT_CREATE_FOR_ALL_USERS;
  process.env.PROJECT_CREATE_FOR_ALL_USERS = 'true';
  t.after(()=> {if (original===undefined) delete process.env.PROJECT_CREATE_FOR_ALL_USERS; else process.env.PROJECT_CREATE_FOR_ALL_USERS=original;});
  const f = await setup(t);
  await f.db.pool.query('UPDATE users SET sysadmin=false WHERE id=$1',[f.outsider.id]);
  const source = await response<Project>(await f.create('SOURCE',{management:'team'}),201);
  const {id} = await response<{id:string}>(await f.request(f.admin,'/projects/templates','POST',{
    name:'Входящая поставка',sourceProjectId:source.id,
  }),201);
  const endpoint = `/projects/templates/${id}`;
  const {rows:[group]} = await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES('Складская группа') RETURNING id");
  const {rows:[branch]} = await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES('Смена склада') RETURNING id");
  await f.db.pool.query('INSERT INTO directory_sync_group_edges(parent_id,child_id) VALUES($1,$2)',[group!.id,branch!.id]);
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[branch!.id,f.member.id]);
  const metadata = {name:'Приёмка поставок',description:'Раскладка кладовщика',access:{userIds:[f.viewer.id],groupIds:[group!.id]}};
  await rejected(await f.request(f.member,endpoint,'PATCH',{name:'Обход'}),403,'FORBIDDEN');
  await rejected(await f.request(f.admin,endpoint,'PATCH',{access:{userIds:[],groupIds:[randomUUID()]}}),404,'NOT_FOUND');
  const updated = await response<typeof metadata>(await f.request(f.admin,endpoint,'PATCH',metadata),200);
  assert.equal(updated.name,metadata.name);
  assert.equal(updated.description,metadata.description);
  assert.deepEqual(updated.access,metadata.access);
  const admin = await response<typeof metadata>(await f.request(f.admin,endpoint),200);
  assert.deepEqual(admin.access,metadata.access);
  await rejected(await f.request(f.member,endpoint),403,'FORBIDDEN');
  const list = async(person:typeof f.admin) => (await response<Page<{id:string}>>(
    await f.request(person,'/projects/templates?limit=100'),200)).items.some(item=>item.id===id);
  assert.equal(await list(f.member),true);
  assert.equal(await list(f.viewer),true);
  assert.equal(await list(f.outsider),false);
  const provision = (person:typeof f.admin,key:string) => f.request(person,'/projects','POST',{key,name:'Приёмка',templateId:id});
  await response<Project>(await provision(f.member,'GRANTED'),201);
  await response<Project>(await provision(f.viewer,'DIRECT'),201);
  await rejected(await provision(f.outsider,'DENIED'),404,'NOT_FOUND');
  await f.db.pool.query('DELETE FROM permission_group_members WHERE group_id=$1 AND user_id=$2',[branch!.id,f.member.id]);
  assert.equal(await list(f.member),false);
  await rejected(await provision(f.member,'REVOKED'),404,'NOT_FOUND');
  await response(await f.request(f.admin,endpoint,'PATCH',{access:null}),200);
  assert.equal(await list(f.outsider),true);
  await response<Project>(await provision(f.outsider,'AVAILABLE'),201);
});
