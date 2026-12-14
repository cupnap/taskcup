import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomBytes} from 'node:crypto';
import type {Issue} from '@taskcup/shared';
import {AccessService, tokenHash} from '../src/core';
import {capturePermissionReads, permissionChangeMatcher, trackPermissionGroups, trackPermissionPeople} from '../src/core/permission-reads';
import {changedPermissionScopes} from '../src/core/permission-snapshot';
import {DirectoryTransport} from '../src/modules/directory-sync/worker';
import {hashPassword} from '../src/modules/sessions';
import {Federation} from '../src/modules/sso/federation';
import {issueFixture, response} from './issues-fixture';
import {addGroup, configure, pause, pending, signIn, until, vote, type Fixture} from './approval-common';

async function epoch(f: Fixture) {
  const {rows:[row]} = await f.db.pool.query<{epoch:string}>('SELECT epoch::text AS epoch FROM permission_change_epoch');
  return row!.epoch;
}

function defer<T>() {
  let resolve!: (value:T)=>void;
  const promise = new Promise<T>(done=>{resolve=done;});
  return {promise,resolve};
}

test('LDAP poll removes a source member while an approval vote reads candidates', {timeout:180_000}, async t=>{
  const f = await issueFixture(t);
  const employee = {externalId:'demo-ledger-77',email:'ledger77@corp.test',name:'Ревизор Белова',active:true};
  const witness = {externalId:'demo-ledger-78',email:'ledger78@corp.test',name:'Ревизор Елисеев',active:true};
  const groupRecord = {externalId:'ledger-reviewers',name:'Комиссия главной книги',members:[
    {type:'User' as const,externalId:employee.externalId},{type:'User' as const,externalId:witness.externalId},
  ]};
  const snapshots = f.app.get(DirectoryTransport);
  snapshots.read = async()=>({users:[employee,witness],groups:[groupRecord]});
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const source = await response<{id:string}>(await f.request(f.admin,'/directory-sync/sources','POST',{
    provider:'ldap',name:'Контролируемый каталог',enabled:true,intervalMinutes:1440,maxDeactivationPercent:100,secret:'local-probe-bind-value',
    config:{url:'ldaps://directory-fixture:9636',baseDn:'dc=example,dc=test',bindDn:'cn=taskcup,dc=example,dc=test',mode:'read-only'},
  }),201);
  const start = () => f.request(f.admin,`/directory-sync/sources/${source.id}/sync`,'POST').then(res=>response<{id:string}>(res,202));
  const finished = async (id:string) => until(async()=>!!(await f.db.pool.query(
    "SELECT FROM directory_sync_runs WHERE id=$1 AND status='succeeded'",[id])).rowCount,20_000,20);
  assert.equal(await finished((await start()).id),true);
  const {rows:[bind]} = await f.db.pool.query<{voter:string;other:string;group:string}>(`SELECT
    (SELECT user_id FROM directory_sync_users WHERE source_id=$1 AND external_id=$2) AS voter,
    (SELECT user_id FROM directory_sync_users WHERE source_id=$1 AND external_id=$3) AS other,
    (SELECT group_id FROM directory_sync_groups WHERE source_id=$1 AND external_id=$4) AS "group"`,
  [source.id, employee.externalId,witness.externalId,groupRecord.externalId]);
  assert.ok(bind?.voter && bind.other && bind.group);
  for (const userId of [bind.voter,bind.other])
    await response(await f.request(f.admin,`/projects/${f.main.id}/members`,'POST',{userId,role:'viewer'}),201);
  const {review} = await configure(f,{approverIds:[],source:{kind:'groups',groupIds:[bind.group]}});
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Согласовать акт сверки поставки',statusId:review.id}),201);
  const round = (await pending(f,issue.key))!;
  const actor = await signIn(f,bind.voter);
  await f.db.pool.query(`UPDATE sessions s SET directory_source_id=d.id,directory_revision=d.revision
    FROM directory_sync_sources d WHERE d.id=$1 AND s.user_id=$2`,[source.id,bind.voter]);
  const recon = await pause(f,'workflow.approval.reconciliation');
  await recon.hold();

  const providerEntered = defer<void>();
  const providerRelease = defer<void>();
  snapshots.read = async()=>{
    providerEntered.resolve();
    await providerRelease.promise;
    return {users:[employee,witness],groups:[{...groupRecord,members:groupRecord.members.slice(1)}]};
  };
  const id = (await start()).id;
  await providerEntered.promise;
  const previous = await epoch(f);
  const chosen = defer<void>();
  const resumeVote = defer<void>();
  const access = f.app.get(AccessService);
  const read = access.readersOfIssues.bind(access);
  let captured = false;
  access.readersOfIssues = async (...args)=>{
    const allowed = await read(...args);
    if (!captured && args[2]==='workflow.approval.vote' && allowed.get(issue.id)?.has(bind.voter)) {
      captured = true;
      chosen.resolve();
      await resumeVote.promise;
    }
    return allowed;
  };
  const signing = vote(f,actor,issue.key,round.id,'decline');
  try {
    const seen = await until(async()=>captured,5_000,20);
    if (!seen) {
      providerRelease.resolve(); resumeVote.resolve();
      const early = await signing;
      const people = (await f.db.pool.query('SELECT user_id,removed_at IS NULL AS active FROM workflow_approval_people WHERE round_id=$1',[round.id])).rows;
      t.diagnostic(JSON.stringify({notCaptured:true,early,round:{id:round.id,needs:(round as {needsApprovers?:boolean}).needsApprovers},people,bind}));
    }
    assert.equal(seen,true);
    await chosen.promise;
    providerRelease.resolve();
    assert.equal(await finished(id),true);
    assert.equal((await f.db.pool.query(`SELECT FROM permission_effective_group_members WHERE group_id=$1 AND user_id=$2`,
      [bind.group,bind.voter])).rowCount,0);
    t.diagnostic(JSON.stringify({ldap:'succeeded',epochBefore:previous,epochAfter:await epoch(f)}));
  } finally {
    providerRelease.resolve();
    resumeVote.resolve();
    access.readersOfIssues = read;
    await recon.end();
  }
  const outcome = await signing;
  t.diagnostic(JSON.stringify({vote:outcome,issueStatus:(await response<Issue>(await f.request(f.admin,'/issues/'+issue.key),200)).statusId}));
  assert.equal(outcome.status,403);
});

test('all eight directory and project writes advance the voting snapshot dependencies', {timeout:180_000}, async t=>{
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const parent = await addGroup(f,'Штатные аудиторы',[f.member.id]);
  const child = await addGroup(f,'Подменная смена',[f.viewer.id]);
  const ordinary = await f.user('Временный аудитор');
  const scimToken = 'trk_'+randomBytes(32).toString('base64url');
  const {rows:[account]} = await f.db.pool.query<{id:string}>(`INSERT INTO users(email,name,service_account)
    VALUES('demo-local-scim@service.invalid','Сервис каталога',true) RETURNING id`);
  await f.db.pool.query(`INSERT INTO api_tokens(owner_id,name,scopes,expires_at,token_hash)
    VALUES($1,'Ключ синхронизации',ARRAY['directory:provision'],now()+interval '1 day',$2)`,[account!.id,tokenHash(scimToken)]);
  const {rows:[source]} = await f.db.pool.query<{id:string}>(`INSERT INTO directory_sync_sources
    (name,provider,config,enabled,service_account_id,max_deactivation_percent) VALUES('SCIM ревью','scim','{}',true,$1,100) RETURNING id`,[account!.id]);
  await f.db.pool.query(`INSERT INTO directory_sync_users(source_id,user_id,external_id,profile)
    SELECT $1,id,'act-55',jsonb_build_object('userName',email) FROM users WHERE id=$2`,[source!.id,ordinary.id]);
  const scim = (active:boolean) => fetch(f.base+'/scim/v2/Users/'+ordinary.id,{
    method:'PATCH',headers:{authorization:'Bearer '+scimToken,'content-type':'application/scim+json',accept:'application/scim+json'},
    body:JSON.stringify({schemas:['urn:ietf:params:scim:api:messages:2.0:PatchOp'],Operations:[{op:'replace',path:'active',value:active}]}),
  });
  const none = '00000000-0000-0000-0000-000000000000';
  const scope = (kind:string, subject:string, target = none) => ({kind,subject,target});
  const inheritance = scope('inheritance',child,parent);
  const ops: [string,number,string,ReturnType<typeof scope>[],()=>Promise<Response>][] = [
    ['member removal',204,f.member.id,[scope('membership',f.member.id,parent)],
      ()=>f.request(f.admin,`/permissions/directory/groups/${parent}/members/${f.member.id}`,'DELETE')],
    ['nesting addition',204,f.viewer.id,[inheritance],
      ()=>f.request(f.admin,`/directory-sync/groups/${parent}/children/${child}`,'PUT')],
    ['group deletion',204,f.viewer.id,[inheritance,scope('membership',f.viewer.id,child)],
      ()=>f.request(f.admin,`/permissions/directory/groups/${child}`,'DELETE')],
    ['project role replacement',201,f.member.id,[scope('project-person',f.main.id,f.member.id)],
      ()=>f.request(f.admin,`/projects/${f.main.id}/members`,'POST',{userId:f.member.id,role:'viewer'})],
    ['deactivate user',200,f.viewer.id,[scope('person',f.viewer.id)],()=>f.request(f.admin,`/users/${f.viewer.id}`,'PATCH',{active:false})],
    ['user deletion',201,f.member.id,[scope('person',f.member.id)],()=>f.request(f.admin,`/users/${f.member.id}/deletion`,'POST')],
    ['SCIM deactivation',200,ordinary.id,[scope('person',ordinary.id)],()=>scim(false)],
    ['SCIM reactivation',200,ordinary.id,[scope('person',ordinary.id)],()=>scim(true)],
  ];
  for (const [label,status,voter,expected,change] of ops) {
    await t.test(label,async()=>{
      const before = await epoch(f);
      const {pool} = f.db;
      const {reads} = await capturePermissionReads(pool,async () => {
        trackPermissionPeople(pool,{projectId:f.main.id},[voter]);
        trackPermissionGroups(pool,[parent]);
      });
      const affects = await permissionChangeMatcher(pool,reads);
      assert.ok(affects);
      const res = await change();
      const body = await res.text();
      const after = await epoch(f);
      t.diagnostic(JSON.stringify({mutation:label,status:res.status,before,after}));
      assert.equal(res.status,status,body);
      assert.ok(BigInt(after) > BigInt(before));
      const {rows} = await pool.query<ReturnType<typeof scope>>(changedPermissionScopes,[before]);
      for (const dependency of expected) {
        assert.ok(rows.some(row => row.kind === dependency.kind && row.subject === dependency.subject &&
          row.target === dependency.target && affects(row)), `Missing voting dependency ${JSON.stringify(dependency)}`);
      }
    });
  }
});

test('direct writes and data migrations share the permission epoch and roll it back with the write', async t => {
  const f = await issueFixture(t);
  const group = await addGroup(f,'Проверка: права, изменённые миграцией',[f.member.id]);
  const child = await addGroup(f,'Проверка: вложенная группа',[f.viewer.id]);
  const {pool} = f.db;
  const changes = [
    ['account suspension','UPDATE users SET active=false WHERE id=$1',[f.viewer.id]],
    ['project role',"UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2",[f.main.id,f.member.id]],
    ['directory edge','INSERT INTO directory_sync_group_edges(parent_id,child_id) VALUES($1,$2)',[group,child]],
    ['data migration',`DO $$
      BEGIN
        DELETE FROM permission_group_members m USING permission_groups g
        WHERE m.group_id=g.id AND g.name='Проверка: права, изменённые миграцией';
      END $$`,[]],
  ] as const;
  for (const [label,sql,values] of changes) await t.test(label,async()=>{
    const before = await epoch(f);
    await pool.query(sql,[...values]);
    assert.ok(BigInt(await epoch(f)) > BigInt(before),label);
  });
  const before = await epoch(f);
  const writer = await pool.connect();
  try {
    await writer.query('BEGIN');
    await writer.query('UPDATE users SET active=true WHERE id=$1',[f.viewer.id]);
    assert.equal(await epoch(f),before);
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
  }
  assert.equal(await epoch(f),before);
});

test('Unchanged SSO claims and zero-row directory writes leave the permission epoch unchanged', async t => {
  const f = await issueFixture(t);
  const {pool} = f.db;
  const group = await addGroup(f, 'Сотрудники отдела поставок', []);
  const federation = f.app.get(Federation);
  const {rows:[account]} = await pool.query<{email:string}>('SELECT email FROM users WHERE id=$1', [f.member.id]);
  await pool.query('UPDATE users SET password_hash=$2 WHERE id=$1',
    [f.member.id, await hashPassword('Пароль локальной учётной записи для теста')]);
  const {rows:[provider]} = await pool.query<{id:string}>(`
    INSERT INTO sso_providers(name,protocol,enabled,config) VALUES('Поставки SSO','oidc',true,'{}') RETURNING id`);
  const identity = {subject:'staff-78', email:account!.email, name:'Координатор поставок', groups:['warehouse']};
  await pool.query('INSERT INTO sso_identities(provider_id,subject,user_id) VALUES($1,$2,$3)',
    [provider!.id, identity.subject, f.member.id]);
  await pool.query('INSERT INTO sso_group_maps(provider_id,attribute,group_id) VALUES($1,$2,$3)',
    [provider!.id, 'warehouse', group]);
  const config = await federation.provider(provider!.id, 'oidc');
  const before = await epoch(f);
  assert.ok((await federation.login(config, identity, {})).session);
  const enrolled = await epoch(f);
  assert.ok(BigInt(enrolled) > BigInt(before));
  assert.ok((await federation.login(config, identity, {})).session);
  await pool.query('DELETE FROM permission_group_members WHERE group_id=$1 AND user_id=$2', [group, f.viewer.id]);
  assert.equal(await epoch(f), enrolled);
});
