import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Actor} from '@taskcup/shared';
import {EntityTools} from '../src/modules/mcp/entity-tools';
import {issueFixture,response} from './issues-fixture';

test('MCP project tools use live project and issue permissions for catalogue, workflow, agile and development data',async t=>{
  const f=await issueFixture(t);
  const catalogue=f.app.get(EntityTools).tools;
  async function invoke(name:string,actor:Actor,input:unknown){
    const tool=catalogue.find(tool=>tool.name===name);
    assert.ok(tool,'Missing MCP tool '+name);
    const result=await tool.run(actor,input);
    assert.ok(tool.output,name+' must advertise its output DTO');
    tool.output.parse(JSON.parse(JSON.stringify(result)));
    return result;
  }
  const actor=(id:string):Actor=>({id,sessionId:'',sysadmin:false});
  const admin=actor(f.admin.id),viewer=actor(f.viewer.id);
  const privateProject=await f.project('HIDDEN');
  const allowed={...admin,token:{id:randomUUID(),scopes:['read' as const],pluginProjectIds:[f.main.id],serviceAccount:false}};
  const projects=await invoke('getVisibleProjectsList',allowed,{}) as {items:{id:string}[]};
  assert.deepEqual(projects.items.map(project=>project.id),[f.main.id]);
  const input={projectId:f.main.id};
  for(const name of ['getProjectIssueTypesMetadata','getProjectStatuses','getProjectFields','getProjectComponents','getProjectVersions','getProjectBoards']){
    assert.ok(await invoke(name,viewer,input),name);
    for(const projectId of [privateProject.id,randomUUID()])
      await assert.rejects(()=>invoke(name,allowed,{projectId}),{status:404},name);
  }
  const name='Критический путь поставки';
  const create={...input,fields:{name}};
  for(const [tool,read] of [['createComponent','getProjectComponents'],['createVersion','getProjectVersions']] as const){
    await assert.rejects(()=>invoke(tool,viewer,create),{status:403});
    const initial=tool==='createVersion'?{...input,fields:{name,startDate:'2026-10-02',releaseDate:'2026-11-17'}}:create;
    const created=await invoke(tool,admin,initial) as {id:string;releaseDate?:string};
    if(tool==='createVersion') assert.equal(created.releaseDate,'2026-11-17');
    const rows=await invoke(read,viewer,input) as {items:{id:string;name:string}[]};
    assert.ok(rows.items.some(row=>row.id===created.id && row.name===name));
  }
  await assert.rejects(()=>invoke('getProjectWorkflow',viewer,input),{status:403});
  const workflow=await invoke('getProjectWorkflow',admin,input) as {live:{workflows:unknown[]};editorUrl:string};
  assert.ok(workflow.live.workflows.length);
  assert.ok(workflow.editorUrl.endsWith('/projects/'+f.main.id+'/settings/workflow'));
  const board=await invoke('createBoard',admin,{...input,fields:{name,kind:'scrum'}}) as {id:string};
  const sprint=await invoke('createSprint',admin,{boardId:board.id,
    fields:{name,startDate:'2026-10-02',endDate:'2026-11-17'}}) as {id:string;startDate:string};
  assert.equal(sprint.startDate,'2026-10-02');
  const sprints=await invoke('getBoardSprints',viewer,{boardId:board.id}) as {items:{id:string}[]};
  assert.ok(sprints.items.some(row=>row.id===sprint.id));
  await assert.rejects(()=>invoke('createSprint',viewer,{boardId:board.id,fields:{name}}),{status:403});
  await assert.rejects(()=>invoke('getBoardSprints',actor(f.outsider.id),{boardId:board.id}),{status:404});
  const issue=await response<{key:string}>(await f.request(f.admin,f.list,'POST',{title:'Проверить ветку поставки'}),201);
  const panel=await invoke('getIssueDevelopment',viewer,{issueKey:issue.key}) as {branches:unknown[]};
  assert.deepEqual(panel.branches,[]);
  const level=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',
    {name:'Экспортный контроль',principals:['role:admin']}),201);
  await response(await f.request(f.admin,'/issues/'+issue.key+'/security','PUT',{levelId:level.id}),204);
  for(const issueKey of ['SHIP-83165',issue.key])
    await assert.rejects(()=>invoke('getIssueDevelopment',viewer,{issueKey}),{status:404});
  assert.ok(await invoke('getIssueDevelopment',admin,{issueKey:issue.key}));
  // Even the owner of a saved resource is restricted to the credential's current project coverage.
  for(const project of [f.main,privateProject]) {
    await f.db.pool.query(`INSERT INTO query_saved_filters(owner_id,name,q,share_kind,project_id)
      VALUES($1,$2,'','project',$3)`,[f.admin.id,'Фильтр '+project.key,project.id]);
    await f.db.pool.query(`INSERT INTO dashboards(owner_id,name,share_kind,project_id)
      VALUES($1,$2,'project',$3)`,[f.admin.id,'Сводка '+project.key,project.id]);
  }
  for(const name of ['getFilters','getDashboards']){
    const rows=await invoke(name,allowed,{limit:10}) as {items:{name:string}[]};
    assert.equal(rows.items.length,1);
    assert.ok(rows.items[0]!.name.includes(f.main.key));
  }
  const draft={key:'AIR',name:'Авиаперевозки'};
  await assert.rejects(()=>invoke('createProject',admin,draft),{status:403});
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[admin.id]);
  const sysadmin={...admin,sysadmin:true};
  const site=await invoke('createProject',sysadmin,draft) as {id:string;key:string};
  assert.equal(site.key,draft.key);
  await assert.rejects(()=>invoke('updateProject',viewer,{projectId:site.id,fields:{name:'Новое имя'}}),{status:404});
  assert.deepEqual((await invoke('updateProject',sysadmin,
    {projectId:site.id,fields:{name:'Северные авиаперевозки'}}) as {name:string}).name,'Северные авиаперевозки');
  const restrictedAdmin={...sysadmin,token:{...allowed.token,scopes:['system:admin' as const]}};
  await assert.rejects(()=>invoke('createProject',restrictedAdmin,{...draft,key:'OUT'}),{status:403});
  assert.equal((await f.db.pool.query("SELECT FROM projects WHERE key='OUT'")).rowCount,0);
  await assert.rejects(async()=>invoke('getProjectComponents',viewer,{projectId:'bad id'}),{name:'ZodError'});
});
