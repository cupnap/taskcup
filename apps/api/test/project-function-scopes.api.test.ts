import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {PermissionScheme} from '@taskcup/shared';
import {mcpRpc} from './fixtures/mcp-rpc';
import {issueFixture,response,type IssueTestUser} from './issues-fixture';

type Fixture=Awaited<ReturnType<typeof issueFixture>>;
type Call=(path:string,method?:string,body?:unknown)=>Promise<Response>;
type Version={id:string;name:string;position:number};

async function siteFixture(t:Parameters<typeof issueFixture>[0]) {
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  return {...f,projectPath:'/projects/'+f.main.id};
}

async function setReleaseManagers(f:Fixture,...people:string[]) {
  const path='/projects/'+f.main.id+'/permissions';
  const {scheme}=await response<{scheme:PermissionScheme}>(await f.request(f.admin,path),200);
  await response(await f.request(f.admin,'/permissions/schemes/'+scheme.id,'PATCH',
    {version:scheme.version,rules:{'releases.manage':['role:admin',...people.map(id=>'user:'+id)]}}),200);
}

const bearer=(f:Fixture,secret:string):Call=>(path,method='GET',body)=>fetch(f.base+path,{method,
  headers:{authorization:'Bearer '+secret,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});

async function personalSecret(f:Fixture,user:IssueTestUser,scopes:string[]) {
  return (await response<{secret:string}>(await f.request(user,'/profile/tokens','POST',{name:'Помощник выпусков',scopes}),201)).secret;
}

async function serviceAccount(f:Fixture) {
  const {id}=await response<{id:string}>(await f.request(f.admin,'/service-accounts','POST',{name:'Сборщик выпусков'}),201);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[f.main.id,id]);
  const secret=async(scopes:string[])=>(await response<{secret:string}>(await f.request(f.admin,'/service-accounts/'+id+'/tokens','POST',
    {name:'Конвейер',scopes}),201)).secret;
  return {id,secret};
}

async function manageVersion(f:Fixture,call:Call,name:string) {
  const versions='/projects/'+f.main.id+'/versions';
  const created=await response<Version>(await call(versions,'POST',{name,startDate:'2027-01-11',releaseDate:'2027-02-15'}),201);
  const expected={id:created.id,projectId:f.main.id,name,description:'',startDate:'2027-01-11',releaseDate:'2027-02-15',
    released:false,archived:false,status:'unreleased',position:created.position,
    progress:{todo:0,inProgress:0,done:0}};
  assert.deepEqual(created,expected);
  assert.deepEqual(await response(await call(versions+'/'+created.id,'PATCH',{description:'Весенняя поставка'}),200),
    {...expected,description:'Весенняя поставка'});
  return created.id;
}

async function deniesAdministration(f:Fixture,call:Call) {
  const project='/projects/'+f.main.id;
  const {scheme}=await response<{scheme:PermissionScheme}>(await f.request(f.admin,project+'/permissions'),200);
  const denied:[string,string,unknown][]=[
    [project+'/members','POST',{userId:f.outsider.id,role:'admin'}],
    [project+'/members/'+f.viewer.id,'DELETE',undefined],
    [project,'PATCH',{name:'Чужое название'}],
    [project+'/components','POST',{name:'Погрузчик'}],
    [project+'/components/settings','PATCH',{projectDefaultAssignee:'unassigned'}],
    [project+'/boards','POST',{name:'Смена',kind:'kanban'}],
    [project+'/custom-fields','POST',{name:'Причал',kind:'text'}],
    [project+'/timeline/settings','PUT',{version:1,childScheduling:'dates'}],
    [project+'/permissions','GET',undefined],
    [project+'/permissions','PUT',{schemeId:scheme.id}],
    ['/permissions/schemes/'+scheme.id,'PATCH',{version:scheme.version,rules:{'permissions.manage':['role:member']}}],
    [project+'/webhooks','POST',{name:'Копия',url:'https://hooks.example.test/',events:['issue.created'],tql:''}],
    ['/profile/tokens','POST',{name:'Вторая область',scopes:['project:admin']}],
    ['/service-accounts','POST',{name:'Второй робот'}],
    [project+'/issues','POST',{title:'Без права записи'}],
  ];
  for (const [path,method,body] of denied)
    assert.equal((await call(path,method,body)).status,403,method+' '+path);
  const after=await response<{scheme:PermissionScheme}>(await f.request(f.admin,project+'/permissions'),200);
  assert.deepEqual(after.scheme,scheme);
}

test('a release token manages versions with a personal right and changes nothing else in the project',async t=>{
  const f=await siteFixture(t);
  const service=await serviceAccount(f);
  await setReleaseManagers(f,service.id,f.member.id);
  const callers:[string,Call][]=[
    ['Поставка службы',bearer(f,await service.secret(['project:releases']))],
    ['Поставка участника',bearer(f,await personalSecret(f,f.member,['project:releases']))],
    // The scope alone restricts an account that is allowed to do everything.
    ['Поставка администратора',bearer(f,await personalSecret(f,f.admin,['project:releases']))],
  ];
  for (const [name,call] of callers) {
    await manageVersion(f,call,name);
    await deniesAdministration(f,call);
  }
});

test('a release scope and a release right are both required and are checked on every request',async t=>{
  const f=await siteFixture(t);
  const service=await serviceAccount(f);
  const versions=f.projectPath+'/versions';
  const release=bearer(f,await service.secret(['project:releases']));
  assert.equal((await release(versions,'POST',{name:'Без права'})).status,403);
  await setReleaseManagers(f,service.id);
  for (const scopes of [['read'],['write'],['read','write'],['project:components','project:boards']])
    assert.equal((await bearer(f,await service.secret(scopes))(versions,'POST',{name:'Без области'})).status,403,scopes.join(' '));
  const id=await manageVersion(f,release,'До отзыва');
  await setReleaseManagers(f);
  assert.equal((await release(versions+'/'+id,'PATCH',{name:'После отзыва'})).status,403);
  assert.equal((await release(versions,'POST',{name:'После отзыва'})).status,403);
  assert.equal((await response<Version>(await release(versions+'/'+id),200)).name,'До отзыва');
  const hidden=await f.project('HIDDEN');
  await response(await release('/projects/'+hidden.id+'/versions','POST',{name:'Чужой проект'}),404);
});

test('tokens issued with project:admin, write and read keep their access',async t=>{
  const f=await siteFixture(t);
  const administrator=bearer(f,await personalSecret(f,f.admin,['project:admin']));
  await manageVersion(f,administrator,'Прежний администратор');
  await response(await administrator(f.projectPath+'/components','POST',{name:'Погрузчик'}),201);
  await response(await administrator(f.projectPath+'/boards','POST',{name:'Смена',kind:'kanban'}),201);
  await response(await administrator(f.projectPath,'PATCH',{name:'Северный терминал'}),200);
  const writer=bearer(f,await personalSecret(f,f.member,['write']));
  await response(await writer(f.list,'POST',{title:'Принять груз'}),201);
  await response(await writer(f.projectPath+'/versions','POST',{name:'Отказ'}),403);
  const reader=bearer(f,await personalSecret(f,f.member,['read']));
  await response(await reader(f.projectPath+'/versions'),200);
  await response(await reader(f.list,'POST',{title:'Отказ'}),403);
});

test('each feature scope opens its own project feature for a project administrator',async t=>{
  const f=await siteFixture(t);
  const features:[string,string,unknown][]=[
    ['project:components','/components',{name:'Погрузчик'}],
    ['project:boards','/boards',{name:'Смена',kind:'kanban'}],
    ['project:goals','/goals',{name:'Сократить простой'}],
    ['project:fields','/custom-fields',{name:'Причал',kind:'text'}],
    ['project:releases','/versions',{name:'Весна'}],
  ];
  for (const [scope] of features) {
    const call=bearer(f,await personalSecret(f,f.admin,[scope]));
    for (const [owner,path,body] of features)
      assert.equal((await call(f.projectPath+path,'POST',body)).status,owner===scope?201:403,scope+' '+path);
  }
});

test('a board scope adds no workflow status and publishes no release',async t=>{
  const f=await siteFixture(t);
  const call=bearer(f,await personalSecret(f,f.admin,['project:boards']));
  type Board={id:string;version:number};
  const business=await response<Board>(await call(f.projectPath+'/boards','POST',{name:'Процесс',kind:'business'}),201);
  await response(await call('/boards/'+business.id+'/statuses','POST',{name:'На причале',category:'todo',version:business.version}),403);
  const kanban=await response<Board>(await call(f.projectPath+'/boards','POST',{name:'Поток',kind:'kanban'}),201);
  await response(await call('/boards/'+kanban.id+'/release','POST',{name:'Минуя область'}),403);
});

test('MCP offers a release token only version changes and hides the other project tools',async t=>{
  const f=await siteFixture(t);
  await f.db.pool.query("UPDATE mcp_settings SET groups='{read,search,write,delete,manage}'");
  await setReleaseManagers(f,f.member.id);
  const rpc=mcpRpc(f.base,await personalSecret(f,f.member,['project:releases']));
  const projectId=f.main.id;
  const created=await rpc.result<Version>('createVersion',{projectId,fields:{name:'Поставка из чата'}});
  assert.equal((await rpc.result<Version>('updateVersion',{projectId,versionId:created.id,fields:{name:'Поставка 2'}})).name,'Поставка 2');
  for (const [name,args] of [['createComponent',{projectId,fields:{name:'Погрузчик'}}],['createBoard',{projectId,fields:{name:'Смена',kind:'kanban'}}],
    ['updateProject',{projectId,fields:{name:'Чужое название'}}],['createIssue',{projectId,title:'Без записи'}]] as const)
    assert.equal((await rpc.call(name,args)).status,403,name);
  const reader=mcpRpc(f.base,await personalSecret(f,f.member,['read']));
  const readable=await reader.names();
  assert.deepEqual((await rpc.names()).filter(name=>!readable.includes(name)),['createVersion','updateVersion']);
  const found=await rpc.discover('create component board version');
  assert.ok(found.includes('createVersion'));
  for (const name of ['createComponent','createBoard','updateBoard','updateProject']) assert.ok(!found.includes(name),name);
  await setReleaseManagers(f);
  const failure=await response<{result:{isError?:boolean;structuredContent:{error:{status:number}}}}>(
    await rpc.call('createVersion',{projectId,fields:{name:'После отзыва'}}),200);
  assert.equal(failure.result.isError,true);
  assert.equal(failure.result.structuredContent.error.status,403);
});
