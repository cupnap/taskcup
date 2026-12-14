import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {tokenHash} from '../src/core';
import {issueFixture,response} from './issues-fixture';

const root = '/scim/v2';
const core = 'urn:ietf:params:scim:schemas:core:2.0:';
const messages = 'urn:ietf:params:scim:api:messages:2.0:';
const patch = (...Operations:Record<string,unknown>[]) => ({schemas:[messages+'PatchOp'],Operations});
type User = {id:string;userName:string;active:boolean;displayName:string;externalId?:string;meta:{location:string}};
type Group = {id:string;displayName:string;members:{value:string;type:string}[]};
type List<T> = {schemas:string[];totalResults:number;itemsPerPage:number;startIndex:number;Resources:T[]};

async function fixture(t:TestContext) {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  async function source(name:string,scopes=['directory:provision']) {
    const secret = 'trk_'+randomBytes(32).toString('base64url');
    const email = randomUUID()+'@service.invalid';
    const {rows:[account]} = await f.db.pool.query<{id:string}>(
      'INSERT INTO users(email,name,service_account) VALUES($1,$2,true) RETURNING id',[email,name]);
    const {rows:[token]} = await f.db.pool.query<{id:string}>(`INSERT INTO api_tokens(owner_id,name,scopes,expires_at,token_hash)
      VALUES($1,$2,$3,now()+interval '1 day',$4) RETURNING id`,[account!.id,name,scopes,tokenHash(secret)]);
    const {rows:[directory]} = await f.db.pool.query<{id:string}>(`INSERT INTO directory_sync_sources(name,provider,config,
      enabled,service_account_id,max_deactivation_percent) VALUES($1,'scim','{}',true,$2,100) RETURNING id`,[name,account!.id]);
    function request(path:string,method='GET',data?:unknown) {
      return fetch(f.base+root+path,{method,headers:{
        authorization:'Bearer '+secret,accept:'application/scim+json','content-type':'application/scim+json',
      },body:data===undefined?undefined:JSON.stringify(data)});
    }
    return {request,id:directory!.id,tokenId:token!.id};
  }
  return {...f,source};
}

const userPayload = (local:string,name:string) => ({
  schemas:[core+'User'],userName:local+'@example.test',externalId:local,
  name:{givenName:name,familyName:'Иванова'},displayName:name+' Иванова',
  emails:[{value:local+'@example.test',type:'work',primary:true}],active:true,
});
const groupPayload = (displayName:string,members:unknown[]=[]) => ({schemas:[core+'Group'],displayName,members});

async function failure(res:Response,status:number,scimType?:string) {
  assert.match(res.headers.get('content-type')??'',/^application\/scim\+json/);
  const body = await response<{status:string;schemas:string[];scimType?:string;detail:string}>(res,status);
  assert.equal(body.status,String(status));
  assert.deepEqual(body.schemas,[messages+'Error']);
  if (scimType) assert.equal(body.scimType,scimType);
  assert.ok(body.detail);
  return body;
}

test('SCIM User provisioning, filter, projection and paged ListResponse (https://www.rfc-editor.org/rfc/rfc7644#section-3.4.2)',async t=>{
  const f = await fixture(t);
  const s = await f.source('Каталог контролируемого доступа');
  const draft = userPayload('polina','Полина');
  const created = await s.request('/Users','POST',draft);
  assert.match(created.headers.get('content-type')??'',/^application\/scim\+json/);
  const location = created.headers.get('location');
  const user = await response<User>(created,201);
  assert.equal(location,user.meta.location);
  assert.match(user.meta.location,new RegExp('/Users/'+user.id+'$'));
  assert.equal(user.displayName,'Полина Иванова');
  assert.equal(user.active,true);
  assert.equal(user.userName,draft.userName);
  await response(await s.request('/Users','POST',userPayload('polinaz','Пелагея')),201);
  await response(await s.request('/Users','POST',userPayload('oleg','Олег')),201);
  const query = new URLSearchParams({
    filter:'(userName sw "POLINA" or userName eq "unknown@example.test") and active eq true',
    count:'1',startIndex:'2',sortBy:'userName',sortOrder:'descending',attributes:'userName,name.givenName',
  });
  const list = await response<List<User>>(await s.request('/Users?'+query),200);
  assert.deepEqual(list.schemas,[messages+'ListResponse']);
  assert.equal(list.totalResults,2);
  assert.equal(list.startIndex,2);
  assert.equal(list.itemsPerPage,1);
  assert.deepEqual(list.Resources,[{schemas:[core+'User'],id:user.id,userName:draft.userName,name:{givenName:'Полина'}}]);
  const empty = await response<List<User>>(await s.request('/Users?count=0'),200);
  assert.equal(empty.totalResults,3);
  assert.deepEqual(empty.Resources,[]);
  await failure(await s.request('/Users?filter='+encodeURIComponent('unknown eq "x"')),400,'invalidFilter');
  await failure(await s.request('/Users?count=NaN'),400);
  await failure(await s.request('/Users','POST',{userName:null}),400);
  await failure(await s.request('/Users','POST',draft),409,'uniqueness');
  const endpoint = await response<{patch:{supported:boolean};filter:{supported:boolean}}>(await s.request('/ServiceProviderConfig'),200);
  assert.equal(endpoint.patch.supported,true);
  assert.equal(endpoint.filter.supported,true);
});

test('SCIM PATCH deactivates and revokes access, and a failed operation rolls back (https://www.rfc-editor.org/rfc/rfc7644#section-3.5.2)',async t=>{
  const f = await fixture(t);
  const s = await f.source('Доступ сотрудников');
  const draft = userPayload('daria','Дарья');
  const person = await response<User>(await s.request('/Users','POST',draft),201);
  const group = await response<Group>(await s.request('/Groups','POST',groupPayload('Отдел закупок',[{value:person.id}])),201);
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/permissions/assignments','POST',{
    kind:'group', roleId:'viewer', subjectId:group.id,
  }),201);
  const hasProjectRole = async (id:string) => (await f.db.pool.query<{allowed:boolean}>(
    "SELECT 'role:viewer'=ANY(permission_subjects($1,$2,false)) AS allowed",[id,f.main.id],
  )).rows[0]!.allowed;
  assert.equal(await hasProjectRole(person.id),true);
  const path = '/Users/'+person.id;
  const {rows:[idp]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO sso_providers(name,protocol,config) VALUES('SSO закупок','oidc','{}') RETURNING id");
  await f.db.pool.query('INSERT INTO sso_identities(provider_id,subject,user_id) VALUES($1,$2,$3)',
    [idp!.id,draft.externalId,person.id]);
  const localSession = randomBytes(32).toString('hex');
  await f.db.pool.query(`INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 day')`,
    [person.id,tokenHash(localSession)]);
  await failure(await s.request(path,'PATCH',patch(
    {op:'replace',path:'active',value:false},
    {op:'replace',path:'id',value:randomUUID()},
  )),400,'mutability');
  assert.equal((await response<User>(await s.request(path),200)).active,true);
  const updated = await response<User>(await s.request(path,'PATCH',patch(
    {op:'Replace',value:{displayName:'Дарья Петрова',active:false}},
  )),200);
  assert.equal(updated.active,false);
  assert.equal(updated.displayName,'Дарья Петрова');
  assert.equal((await f.db.pool.query('SELECT FROM sessions WHERE user_id=$1',[person.id])).rowCount,0);
  const again = await response<User>(await s.request(path,'PATCH',patch({op:'Replace',path:'active',value:true})),200);
  assert.equal(again.active,true);
  await response(await s.request(path,'DELETE'),204);
  await failure(await s.request(path),404);
  assert.equal((await f.db.pool.query('SELECT FROM users WHERE id=$1 AND NOT active',[person.id])).rowCount,1);
  const replacement = await response<User>(await s.request('/Users','POST',draft),201);
  assert.notEqual(replacement.id,person.id);
  assert.equal(await hasProjectRole(replacement.id),false);
  assert.deepEqual((await response<Group>(await s.request('/Groups/'+group.id),200)).members,[]);
  assert.equal((await f.db.pool.query('SELECT FROM sso_identities WHERE provider_id=$1 AND subject=$2',
    [idp!.id,draft.externalId])).rowCount,0);
  const audit = await f.db.pool.query(`SELECT FROM audit_entries WHERE credential_id=$1 AND object_id=$2
    AND action='directory-sync.provision' AND via='service'`,[s.tokenId,person.id]);
  assert.ok(audit.rowCount);
});

test('SCIM Groups isolates source members, guards read-only Taskcup edits, and supports value-path PATCH (https://www.rfc-editor.org/rfc/rfc7644#section-3.5.2.2)',async t=>{
  const f = await fixture(t);
  const a = await f.source('Основной каталог');
  const b = await f.source('Отдельный каталог');
  const alice = await response<User>(await a.request('/Users','POST',userPayload('alice','Алиса')),201);
  const outsider = await response<User>(await b.request('/Users','POST',userPayload('alex','Алексей')),201);
  const group = await response<Group>(await a.request('/Groups','POST',groupPayload('Поддержка',[{value:alice.id}])),201);
  assert.deepEqual(group.members.map(m=>[m.value,m.type]),[[alice.id,'User']]);
  const path = '/Groups/'+group.id;
  const hidden = await failure(await b.request(path),404);
  assert.deepEqual(hidden,await failure(await b.request('/Groups/'+randomUUID()),404));
  await failure(await a.request(path,'PATCH',patch(
    {op:'replace',path:'displayName',value:'Внешняя поддержка'},
    {op:'add',path:'members',value:[{value:outsider.id}]},
  )),400,'invalidValue');
  assert.equal((await response<Group>(await a.request(path),200)).displayName,'Поддержка');
  const nested = await response<Group>(await a.request('/Groups','POST',groupPayload('Уровень 2')),201);
  const changed = await response<Group>(await a.request(path,'PATCH',patch(
    {op:'Remove',path:'members[value eq "'+alice.id+'"]'},
    {op:'Add',path:'members',value:[{value:nested.id,type:'Group'}]},
  )),200);
  assert.deepEqual(changed.members.map(m=>[m.value,m.type]),[[nested.id,'Group']]);
  await failure(await a.request('/Groups/'+nested.id,'PATCH',patch({op:'add',path:'members',value:[{value:group.id,type:'Group'}]})),
    409);
  const filtered = await response<List<Group>>(await a.request('/Groups/.search','POST',{
    schemas:[messages+'SearchRequest'],filter:'members[value eq "'+nested.id+'"]',excludedAttributes:'members.display',
  }),200);
  assert.equal(filtered.totalResults,1);
  assert.equal(filtered.Resources[0]?.id,group.id);
  assert.equal('display' in filtered.Resources[0]!.members[0]!,false);
  const replaced = await response<Group>(await a.request(path,'PUT',groupPayload('Группа поддержки',[{value:nested.id}])),200);
  assert.equal(replaced.displayName,'Группа поддержки');
  await response(await f.request(f.admin,'/permissions/directory/groups/'+group.id+'/members/'+f.outsider.id,'PUT'),409);
  await response(await f.request(f.admin,'/permissions/directory/groups/'+group.id,'PATCH',{name:'Ручное имя'}),409);
  await response(await a.request(path,'DELETE'),204);
  await failure(await a.request(path),404);
});

test('SCIM discovery and mutation require a provision token bound to an active source',async t=>{
  const f = await fixture(t);
  const s = await f.source('Активный источник');
  const wrong = await f.source('Только чтение',['read']);
  await failure(await wrong.request('/Users'),403);
  await failure(await f.request(f.admin,root+'/Users'),403);
  await failure(await fetch(f.base+root+'/Users'),401);
  await response(await s.request('/ResourceTypes/User'),200);
  await response(await s.request('/Schemas/'+core+'User'),200);
  type Content = {content:Record<string,unknown>};
  const spec = await response<{paths:{'/scim/v2/Users':{post:{
    'x-token-scopes':string[];security:unknown[];requestBody:Content;responses:Record<string,Content>;
  }}}}>(await fetch(f.base+'/openapi.json'),200);
  const operation = spec.paths['/scim/v2/Users'].post;
  assert.deepEqual(operation['x-token-scopes'],['directory:provision']);
  assert.deepEqual(operation.security,[{bearerAuth:[]}]);
  assert.ok(operation.requestBody.content['application/scim+json']);
  assert.ok(operation.responses['201']?.content['application/scim+json']);
  assert.ok(operation.responses['409']?.content['application/scim+json']);
  await f.db.pool.query('UPDATE directory_sync_sources SET enabled=false WHERE id=$1',[s.id]);
  await failure(await s.request('/Users','POST',userPayload('late','Валерия')),403);
  await f.db.pool.query('UPDATE directory_sync_sources SET enabled=true WHERE id=$1',[s.id]);
  await response(await s.request('/Users','POST',userPayload('late','Валерия')),201);
  await f.db.pool.query('UPDATE api_tokens SET revoked_at=now() WHERE id=$1',[s.tokenId]);
  await failure(await s.request('/Users','POST',userPayload('revoked','Дарья')),401);
  assert.equal((await f.db.pool.query("SELECT FROM users WHERE email='revoked@example.test'")).rowCount,0);
});

test('SCIM rechecks credential revocation and source disablement after an admitted request waits',async t=>{
  const f = await fixture(t);
  for (const cause of ['disabled','revoked'] as const) {
    const s = await f.source('Гонка '+cause);
    const client = await f.db.pool.connect();
    let pending:Promise<Response>|undefined;
    try {
      await client.query('BEGIN');
      await client.query('SELECT FROM directory_sync_sources WHERE id=$1 FOR UPDATE',[s.id]);
      pending = s.request('/Users','POST',userPayload('scim.'+cause,'Валентина'));
      let waiting = false;
      for (let attempt=0;attempt<150;attempt++) {
        waiting = !!(await f.db.pool.query(`SELECT FROM pg_stat_activity WHERE datname=current_database()
          AND query LIKE 'SELECT id,max_deactivation_percent%FOR UPDATE' AND wait_event_type='Lock'`)).rowCount;
        if (waiting) break;
        await delay(10);
      }
      assert.ok(waiting,'provisioning request reached the source lock');
      if (cause==='disabled') await client.query('UPDATE directory_sync_sources SET enabled=false WHERE id=$1',[s.id]);
      else await client.query('UPDATE api_tokens SET revoked_at=clock_timestamp() WHERE id=$1',[s.tokenId]);
      await client.query('COMMIT');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    await failure(await pending!,cause==='disabled'?403:401);
    assert.equal((await f.db.pool.query('SELECT FROM directory_sync_users WHERE source_id=$1',[s.id])).rowCount,0);
  }
});

test('SCIM rolling deactivation guard counts separate requests and preserves failed PATCH and DELETE',async t=>{
  const f = await fixture(t);
  const s = await f.source('Защита от отключения');
  const first = await response<User>(await s.request('/Users','POST',userPayload('iri','Ирина')),201);
  const second = await response<User>(await s.request('/Users','POST',userPayload('iva','Иван')),201);
  const third = await response<User>(await s.request('/Users','POST',userPayload('iva.p','Иван')),201);
  await f.db.pool.query('UPDATE directory_sync_sources SET max_deactivation_percent=20 WHERE id=$1',[s.id]);
  const deactivate = (id:string,active:boolean) => s.request('/Users/'+id,'PATCH',patch({op:'replace',path:'active',value:active}));
  await response(await deactivate(first.id,false),200);
  await response(await deactivate(first.id,true),200);
  await f.db.pool.query(`UPDATE directory_sync_deactivation_events SET occurred_at=now()-interval '23 hours'
    WHERE source_id=$1 AND user_id=$2`,[s.id,first.id]);
  await response(await deactivate(first.id,false),200);
  await response(await deactivate(first.id,true),200);
  await f.db.pool.query(`UPDATE directory_sync_deactivation_events SET occurred_at=now()-interval '25 hours'
    WHERE source_id=$1 AND user_id=$2 AND occurred_at<now()-interval '12 hours'`,[s.id,first.id]);
  await failure(await deactivate(second.id,false),409);
  await failure(await s.request('/Users/'+third.id,'DELETE'),409);
  assert.equal((await response<User>(await s.request('/Users/'+second.id),200)).active,true);
  assert.equal((await response<User>(await s.request('/Users/'+third.id),200)).active,true);
  await f.db.pool.query('UPDATE directory_sync_sources SET max_deactivation_percent=100 WHERE id=$1',[s.id]);
  await response(await s.request('/Users/'+third.id,'DELETE'),204);
});

test('SCIM offboarding audits and alerts only system administrators when the last project administrator leaves',async t=>{
  const f = await fixture(t);
  const s = await f.source('Каталог руководителей');
  const lead = await response<User>(await s.request('/Users','POST',userPayload('lead','Лидия')),201);
  await f.db.pool.query("UPDATE project_members SET role='member' WHERE project_id=$1 AND role='admin'",[f.main.id]);
  await f.db.pool.query("DELETE FROM permission_assignments WHERE project_id=$1 AND role_id='admin'",[f.main.id]);
  await f.db.pool.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'admin')",[f.main.id,lead.id]);

  const person = '/Users/'+lead.id;
  await response(await s.request(person,'PATCH',patch({op:'replace',path:'active',value:false})),200);
  await response(await s.request(person,'DELETE'),204);
  assert.equal((await f.db.pool.query(`SELECT FROM audit_entries WHERE project_id=$1
    AND route='directory-sync/project-without-administrator'`,[f.main.id])).rowCount,1);
  const notice = async (user:Parameters<typeof f.request>[0]) => response<{items:{systemNotice?:string}[]}>(
    await f.request(user,'/notifications'),200);
  assert.equal((await notice(f.admin)).items.filter(item=>item.systemNotice==='directory-sync.project-without-administrator').length,1);
  assert.ok((await notice(f.member)).items.every(item=>item.systemNotice!=='directory-sync.project-without-administrator'));
});

test('SCIM removals count lost product access through nested groups without classifying budget refusal as uniqueness',async t=>{
  const f = await fixture(t);
  const s = await f.source('Каталог лицензий');
  const first = await response<User>(await s.request('/Users','POST',userPayload('permit.anna','Анна')),201);
  const second = await response<User>(await s.request('/Users','POST',userPayload('permit.boris','Борис')),201);
  await response(await s.request('/Users','POST',userPayload('permit.vera','Вера')),201);
  const member = (value:string,type='User')=>({value,type});
  const branch = await response<Group>(await s.request('/Groups','POST',groupPayload('Сотрудники',[member(first.id),member(second.id)])),201);
  const root = await response<Group>(await s.request('/Groups','POST',groupPayload('Доступ к продукту',[member(branch.id,'Group')])),201);
  const alternate = await response<Group>(await s.request('/Groups','POST',groupPayload('Резервный доступ',[member(first.id)])),201);
  await f.db.pool.query('UPDATE permission_groups SET directory_product_access=true WHERE id=ANY($1::uuid[])',[[root.id,alternate.id]]);
  await f.db.pool.query('UPDATE directory_policy SET product_access_required=true');
  await f.db.pool.query('UPDATE directory_sync_sources SET max_deactivation_percent=20 WHERE id=$1',[s.id]);

  const removeFirst = patch({op:'remove',path:'members[value eq "'+first.id+'"]'});
  await response(await s.request('/Groups/'+branch.id,'PATCH',removeFirst),200); // Alternate grant preserves admission.
  await response(await s.request('/Groups/'+alternate.id,'PATCH',removeFirst),200);
  const blocked = await failure(await s.request('/Groups/'+root.id,'PATCH',
    patch({op:'remove',path:'members[value eq "'+branch.id+'"]'})),409);
  assert.equal(blocked.scimType,undefined);
  assert.match(blocked.detail,/deactivation limit/i);
  assert.equal((await response<Group>(await s.request('/Groups/'+root.id),200)).members[0]?.value,branch.id);
  const cycle = await failure(await s.request('/Groups/'+branch.id,'PATCH',
    patch({op:'add',path:'members',value:[member(root.id,'Group')]})),409);
  assert.equal(cycle.scimType,undefined);
  assert.match(cycle.detail,/cycle/i);
  const {rows} = await f.db.pool.query<{id:string;allowed:boolean}>(`SELECT u.id,directory_product_allowed(u) AS allowed
    FROM users u WHERE u.id=ANY($1::uuid[])`,[[first.id,second.id]]);
  assert.deepEqual(new Map(rows.map(r=>[r.id,r.allowed])),new Map([[first.id,false],[second.id,true]]));
});
