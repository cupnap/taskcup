import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import type {ProjectSyncPreview} from '@taskcup/shared';
import {jiraEnvironment} from '../src/modules/peer-sync/providers/jira-project-environment';
import {searchIssues} from '../src/modules/peer-sync/providers/jira-project-issues';
import type {ProjectSource} from '../src/modules/peer-sync/project-source';
import type {PeerTransport} from '../src/modules/peer-sync/remote-transport';
import {issue} from './fixtures/project-source-jira';
import {PassSource,origin,passFixture} from './fixtures/project-sync-pass';
import {response} from './issues-fixture';

const types=[
  {id:'10000',name:'Эпик',untranslatedName:'Epic',hierarchyLevel:1,subtask:false},
  {id:'10001',name:'Задача',untranslatedName:'Task',hierarchyLevel:0,subtask:false},
  {id:'10002',name:'Подзадача',untranslatedName:'Sub-task',hierarchyLevel:-1,subtask:true},
  {id:'10003',name:'Баг',untranslatedName:'Bug',hierarchyLevel:0,subtask:false},
];
const mapping={types:{},statuses:{},priorities:{},people:{}};
async function transfer(t:TestContext,unknown=false,explicit=false) {
  const identity=(n:number)=>({id:String(30000+n),key:'SHOP-'+n});
  const issues=types.slice(0,3).map(({id,name},index)=>({...identity(index+1),fields:{...issue.fields,project:origin,
    issuetype:{id,name},parent:index?identity(index):null,comment:{total:0},worklog:{total:0},attachment:[]}}));
  const reply=(value:unknown)=>({status:200,headers:{},body:Buffer.from(JSON.stringify(value))});
  const transport={site:{baseUrl:'https://warehouse.example'},readSprintCatalogue:false,readPage:async(path:string)=>{
    const url=new URL(path,'https://warehouse.example');
    switch (url.pathname) {
      case '/project/417/statuses':return reply(types.map(({id,untranslatedName:name,subtask})=>({id,name,subtask,
        self:'https://warehouse.example/rest/api/3/issuetype/'+id,statuses:[{...issue.fields.status,statusCategory:{key:'new'}}]})));
      case '/issuetype/project':
        assert.equal(url.searchParams.get('projectId'),origin.id);
        return reply([...types].reverse().map(type=>unknown && type.id==='10003'?{...type,hierarchyLevel:undefined}:type));
      case '/serverInfo':return reply({serverTime:issue.fields.updated});
      case '/search/jql':return reply({isLast:true,issues});
      case '/field/search':case '/project/417/component':case '/project/417/version':return reply({startAt:0,isLast:true,values:[]});
      default:throw Error(url.pathname);
    }
  }} as unknown as PeerTransport;
  const source=Object.assign(new PassSource(),{environment:jiraEnvironment.bind(null,transport),
    issues:(...args:Parameters<ProjectSource['issues']>)=>searchIssues(transport,...args,false)});
  const f=await passFixture(t,source);
  const selected:Record<string,string>={};
  if (explicit) {
    const preview=await response<ProjectSyncPreview>(await f.request(f.admin,f.path+'/preview','POST',f.selection),200);
    for (const option of preview.options.types) {
      assert.ok(option.suggested,option.name);
      selected[option.id]=option.suggested;
    }
    assert.equal(preview.targets.types.find(row=>row.id===selected['10001'])?.name,'Task');
  }
  await response(await f.request(f.admin,f.path+'/start','POST',{...f.selection,mapping:{...mapping,types:selected}}),200);
  const pass=await f.idle();
  return {...f,pass,selected,restoreLevel:()=>{unknown=false;},projectId:(await f.status())!.projectId};
}

test('Jira preview keeps the selected global catalogue IDs on imported issues',async t=>{
  const f=await transfer(t,false,true);
  const {rows}=await f.db.pool.query(`SELECT t.catalogue_id,c.team_project_id FROM issues i JOIN issue_types t ON t.id=i.type_id
    JOIN issue_type_catalogue c ON c.id=t.catalogue_id WHERE i.project_id=$1 ORDER BY i.number`,[f.projectId]);
  assert.deepEqual(rows,types.slice(0,3).map(type=>({catalogue_id:f.selected[type.id],team_project_id:null})));
});

for (const explicit of [true,false]) test('Jira project type names are unique including disabled types ('+(explicit?'preview':'automatic')+')',async t=>{
  const f=await transfer(t,false,explicit);
  const {rows}=await f.db.pool.query(`SELECT lower(name) AS name FROM issue_types WHERE project_id=$1
    GROUP BY lower(name) HAVING count(*)>1 ORDER BY 1`,[f.projectId]);
  assert.deepEqual(rows,[]);
});

test('Jira imports epic, task and subtask with both parents',async t=>{
  const f=await transfer(t);
  const {rows}=await f.db.pool.query(`SELECT i.number,c.level,p.number AS parent FROM issues i JOIN issue_types t ON t.id=i.type_id
    JOIN issue_type_catalogue c ON c.id=t.catalogue_id LEFT JOIN issues p ON p.id=i.parent_id WHERE i.project_id=$1 ORDER BY i.number`,[f.projectId]);
  assert.deepEqual(rows,[{number:1,level:'epic',parent:null},{number:2,level:'standard',parent:1},{number:3,level:'subtask',parent:2}]);
  assert.equal((await f.db.pool.query('SELECT FROM peer_project_waiting_children WHERE site_id=$1',[f.pass.site_id])).rowCount,0);
});

test('Jira remap reuses Russian template types without duplicates',async t=>{
  const f=await transfer(t);
  const catalogue=async()=>(await f.db.pool.query<{id:string;name:string}>(
    'SELECT id,name FROM issue_types WHERE project_id=$1 AND available ORDER BY id',[f.projectId])).rows;
  const before=await catalogue();
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,f.path+'/preview','POST',f.selection),200);
  await response(await f.request(f.admin,f.path+'/mapping','POST',{...f.selection,revision:preview.mappingRevision,mapping}),200);
  await f.idle();
  const after=await catalogue();
  assert.deepEqual(after,before);
  assert.deepEqual(after.map(row=>row.name).sort(),['Эпик','Задача','Подзадача','Баг','История'].sort());
});

test('Jira reports an unknown hierarchy level by remote type id',async t=>{
  const f=await transfer(t,true);
  const warnings=async()=>(await f.db.pool.query(
    "SELECT warning_codes FROM peer_project_reports WHERE site_id=$1 AND remote_id='types:10003'",[f.pass.site_id])).rows;
  assert.deepEqual(await warnings(),[{warning_codes:['unknown-type-level']}]);
  f.restoreLevel();
  await f.wake();await f.idle();
  assert.deepEqual(await warnings(),[]);
});
