import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFile} from 'node:fs/promises';
import {test, type TestContext} from 'node:test';
import {directorySyncSettingsSchema} from '@taskcup/shared';
import {authenticateDirectory,readDirectory,resetLdapPassword,validateCrowdSession,writeLdapDirectory} from '../src/modules/directory-sync/connectors';
import {ApiError} from '../src/core';
import {createTestServer} from './harness';

const https = 'https://directory-fixture:9443';
const errorCode = (code:string)=>(error:unknown)=>error instanceof ApiError &&
  (error.getResponse() as {error:{code:string}}).error.code===code;
async function fixture(t:TestContext) {
  const previous = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = 'directory-fixture';
  t.after(()=>{
    if (previous===undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST=previous;
  });
  const server = await createTestServer();
  t.after(()=>server.close());
  return server.db;
}

test('Google Workspace users, groups and members use documented types and complete every page (developers.google.com/workspace/admin/directory/v1/guides/manage-groups)',async t=>{
  const db = await fixture(t);
  const parsed = directorySyncSettingsSchema.parse({provider:'google',config:{
    delegatedAdmin:'admin@example.test',clientEmail:'taskcup@example.test',apiUrl:https,tokenUrl:https+'/token',
  }});
  assert.equal(parsed.provider,'google');
  const key = await readFile('/certs/server.key','utf8');
  const snapshot = await readDirectory(db,parsed,key);
  assert.deepEqual(snapshot.users.map(person=>[person.externalId,person.email,person.name,person.active]),[
    ['000000000000000000001','example-operator@example.test','Дежурный Примеров',true],
    ['000000000000000000003','example-disabled@example.test','Оператор Тестов',false],
    ['000000000000000000002','example-archived@example.test','Участник Архивный',false],
  ]);
  assert.deepEqual(snapshot.groups.map(group=>[group.externalId,group.name,group.members]),[
    ['0000000000001','Сотрудники',[
      {externalId:'000000000000000000001',type:'User'},{externalId:'0000000000002',type:'Group'},
    ]],
    ['0000000000002','Дежурные',[{externalId:'000000000000000000003',type:'User'}]],
  ]);
  for (const failure of ['unavailable','malformed'])
    await assert.rejects(readDirectory(db,{...parsed,config:{...parsed.config,apiUrl:https+'/'+failure}},key),
      errorCode('DIRECTORY_UPSTREAM_INVALID'));
  await db.pool.query("UPDATE policy_settings SET outgoing_domains=ARRAY['other.example.test']");
  await assert.rejects(readDirectory(db,parsed,key),errorCode('OUTBOUND_ADDRESS'));
});

test('Crowd expands users, preserves inactive users and imports direct nested groups (developer.atlassian.com/server/crowd/rest/v700/api-group-search)',async t=>{
  const db = await fixture(t);
  const parsed = directorySyncSettingsSchema.parse({provider:'crowd',config:{application:'taskcup',url:https+'/crowd'}});
  assert.equal(parsed.provider,'crowd');
  const secret='fixture-crowd-secret';
  const snapshot = await readDirectory(db,parsed,secret);
  assert.deepEqual(snapshot.users.map(person=>[person.externalId,person.name,person.active]),[
    ['key:00000000000000000001','Дежурный Примеров',true],
    ['key:00000000000000000002','Оператор Тестов',false],
  ]);
  assert.deepEqual(snapshot.groups.map(group=>[group.name,group.members]),[
    ['crowd-developers',[{externalId:'key:00000000000000000001',type:'User'}]],
    ['crowd-administrators',[{externalId:'name:crowd-developers',type:'Group'}]],
  ]);
  assert.equal(await authenticateDirectory(db,parsed,secret,'example-operator','fixture-user-password'),'key:00000000000000000001');
  assert.equal(await authenticateDirectory(db,parsed,secret,'example-operator','invalid'),null);
  assert.equal(await validateCrowdSession(db,parsed,secret,'crowd-fixture-token','10.0.0.4'),'key:00000000000000000001');
  assert.equal(await validateCrowdSession(db,parsed,secret,'crowd-fixture-token','10.0.0.5'),null);
});

test('LDAPS pages groups and users across one socket and binds the matching person (rfc-editor.org/rfc/rfc2696)',async t=>{
  const db = await fixture(t);
  const parsed = directorySyncSettingsSchema.parse({provider:'ldap',config:{
    url:'ldaps://directory-fixture:9636',bindDn:'cn=taskcup,dc=example,dc=test',baseDn:'dc=example,dc=test',
    userBaseDn:'ou=people,dc=example,dc=test',groupBaseDn:'ou=groups,dc=example,dc=test',
  }});
  assert.equal(parsed.provider,'ldap');
  const secret='fixture-bind-secret';
  const snapshot = await readDirectory(db,parsed,secret);
  await t.test('OpenLDAP preserves an account after a temporary lock expires (openldap.org/software/man.cgi?query=slapo-ppolicy)',async()=>{
    assert.equal(snapshot.users.find(person=>person.email==='example-operator@example.test')?.active,true);
    assert.equal(await authenticateDirectory(db,parsed,secret,'example-operator','fixture-user-password'),
      'ead82c40-ef97-42c7-a271-71f2b9d46b70');
  });
  assert.deepEqual(snapshot.users.map(person=>[person.externalId,person.email,person.active]),[
    ['ead82c40-ef97-42c7-a271-71f2b9d46b70','example-operator@example.test',true],
    ['bfd82c40-ef97-42c7-a271-71f2b9d46b70','example-disabled@example.test',false],
  ]);
  assert.deepEqual(snapshot.groups.map(group=>[group.name,group.members]),[
    ['Разработка',[
      {externalId:'ead82c40-ef97-42c7-a271-71f2b9d46b70',type:'User'},
      {externalId:'ad80e29b-d6f2-4158-8293-159a4c7fe295',type:'Group'},
    ]],
    ['Дежурные',[{externalId:'bfd82c40-ef97-42c7-a271-71f2b9d46b70',type:'User'}]],
  ]);
  assert.equal(await authenticateDirectory(db,parsed,secret,'example-operator@example.test','fixture-user-password'),
    'ead82c40-ef97-42c7-a271-71f2b9d46b70');
  assert.equal(await authenticateDirectory(db,parsed,secret,'*)(uid=*)','fixture-user-password'),null);
  assert.equal(await authenticateDirectory(db,parsed,secret,'example-operator','bad'),null);
});

test('Active Directory reads binary stable IDs, disabled accounts, ranged members and primary groups (learn.microsoft.com/windows/win32/adsi/attribute-range-retrieval)',async t=>{
  const db = await fixture(t);
  const settings = directorySyncSettingsSchema.parse({provider:'ldap',config:{
    vendor:'ad',url:'ldaps://directory-fixture:9636',bindDn:'cn=taskcup,dc=example,dc=test',baseDn:'dc=example,dc=test',
    userBaseDn:'ou=ad-people,dc=example,dc=test',groupBaseDn:'ou=ad-groups,dc=example,dc=test',
  }});
  assert.equal(settings.provider,'ldap');
  const snapshot = await readDirectory(db,settings,'fixture-bind-secret');
  const adId = (n:number)=>'guid:'+Buffer.from('0302a0001234567890abcdef0000000'+n,'hex').toString('base64url');
  assert.deepEqual(snapshot.users.map(person=>[person.externalId,person.email,person.active]),[
    [adId(1),'example-operator@ad.example.test',true],[adId(2),'example-disabled@ad.example.test',false],
  ]);
  assert.deepEqual(snapshot.users.map(person=>person.profile),[
    {username:'example-operator',upn:'example-operator@ad.example.test'}, {username:'example-disabled'},
  ]);
  const withCustomLogin = {...settings,config:{...settings.config,userNameAttribute:'displayName'}};
  const custom = await readDirectory(db,withCustomLogin,'fixture-bind-secret');
  assert.deepEqual(custom.users[0]?.profile,{username:'example-operator',bindUsername:'Дежурный Примеров',upn:'example-operator@ad.example.test'});
  assert.deepEqual(snapshot.groups.map(group=>[group.externalId,group.name,group.members]),[
    [adId(3),'Инженеры',[
      {externalId:adId(1),type:'User'},{externalId:adId(4),type:'Group'},{externalId:adId(2),type:'User'},
    ]],
    [adId(4),'Релизы',[{externalId:adId(2),type:'User'}]],
  ]);
  assert.equal(await authenticateDirectory(db,settings,'fixture-bind-secret','example-operator@ad.example.test','fixture-user-password'),adId(1));
  assert.equal(await authenticateDirectory(db,settings,'fixture-bind-secret','example-disabled','fixture-user-password'),null);
});

test('LDAP writeback applies profile and group membership changes idempotently only in read/write mode (rfc-editor.org/rfc/rfc4511)',async t=>{
  const db = await fixture(t);
  const parsed = directorySyncSettingsSchema.parse({provider:'ldap',config:{
    url:'ldaps://directory-fixture:9636',bindDn:'cn=taskcup,dc=example,dc=test',baseDn:'dc=example,dc=test',
    userBaseDn:'ou=people,dc=example,dc=test',groupBaseDn:'ou=groups,dc=example,dc=test',
  }});
  assert.equal(parsed.provider,'ldap');
  const secret = 'fixture-bind-secret';
  const settings = {...parsed,config:{...parsed.config,mode:'read-write' as const}};
  const userId = 'ead82c40-ef97-42c7-a271-71f2b9d46b70';
  const groupId = 'ad80e29b-d6f2-4158-8293-159a4c7fe295';
  const userEdit = {operation:'user-update',externalId:userId,name:'Дежурный Примеров — дежурная'} as const;
  const memberEdit = {operation:'group-member',externalId:groupId,memberId:userId,memberType:'User',add:true} as const;
  await assert.rejects(async()=>writeLdapDirectory(db,parsed,secret,userEdit),errorCode('DIRECTORY_READ_ONLY'));
  try {
    await writeLdapDirectory(db,settings,secret,userEdit);
    await writeLdapDirectory(db,settings,secret,memberEdit);
    await writeLdapDirectory(db,settings,secret,memberEdit);
    const snapshot = await readDirectory(db,settings,secret);
    assert.equal(snapshot.users.find(row=>row.externalId===userId)?.name,userEdit.name);
    assert.equal(snapshot.groups.find(row=>row.externalId===groupId)?.members.filter(row=>row.externalId===userId).length,1);
  } finally {
    await writeLdapDirectory(db,settings,secret,{...userEdit,name:'Дежурный Примеров'});
    await writeLdapDirectory(db,settings,secret,{...memberEdit,add:false});
  }
});

test('LDAP creates user and group records idempotently using their configured bases (rfc-editor.org/rfc/rfc4511)',async t=>{
  const db = await fixture(t);
  const settings = directorySyncSettingsSchema.parse({provider:'ldap',config:{
    mode:'read-write',url:'ldaps://directory-fixture:9636',bindDn:'cn=taskcup,dc=example,dc=test',baseDn:'dc=example,dc=test',
    userBaseDn:'ou=people,dc=example,dc=test',groupBaseDn:'ou=groups,dc=example,dc=test',
  }});
  assert.equal(settings.provider,'ldap');
  const secret = 'fixture-bind-secret';
  const username = 'team-'+randomBytes(4).toString('hex');
  const name = 'Команда '+username;
  const newUser = {operation:'user-create',name:'Участник Примеров',surname:'Примеров',username,email:username+'@example.test'} as const;
  let userId:string|undefined;
  let groupId:string|undefined;
  try {
    await writeLdapDirectory(db,settings,secret,newUser);
    await writeLdapDirectory(db,settings,secret,newUser);
    const people = (await readDirectory(db,settings,secret)).users.filter(user=>user.email===newUser.email);
    assert.equal(people.length,1);
    const account=people[0]!;
    userId = account.externalId;
    assert.equal(account.name,newUser.name);
    const password = 'Новый пароль — '+randomBytes(10).toString('hex');
    assert.equal(await authenticateDirectory(db,settings,secret,username,password),null);
    await resetLdapPassword(db,settings,secret,userId,password);
    assert.equal(await authenticateDirectory(db,settings,secret,username,password),userId);
    const newGroup = {operation:'group-create',name,initialMember:{type:'User',externalId:userId}} as const;
    await writeLdapDirectory(db,settings,secret,newGroup);
    await writeLdapDirectory(db,settings,secret,newGroup);
    const groups = (await readDirectory(db,settings,secret)).groups.filter(group=>group.name===name);
    assert.equal(groups.length,1);
    groupId = groups[0]!.externalId;
    assert.deepEqual(groups[0]!.members,[{externalId:userId,type:'User'}]);
  } finally {
    if (groupId) await writeLdapDirectory(db,settings,secret,{operation:'group-delete',externalId:groupId});
    if (userId) await writeLdapDirectory(db,settings,secret,{operation:'user-delete',externalId:userId});
  }
});

test('AD creates a disabled account until activation and supports the secure unicodePwd reset (learn.microsoft.com/windows/win32/ad/creating-a-user)',async t=>{
  const db = await fixture(t);
  const settings = directorySyncSettingsSchema.parse({provider:'ldap',config:{
    mode:'read-write',vendor:'ad',url:'ldaps://directory-fixture:9636',bindDn:'cn=taskcup,dc=example,dc=test',baseDn:'dc=example,dc=test',
    userBaseDn:'ou=ad-people,dc=example,dc=test',groupBaseDn:'ou=ad-groups,dc=example,dc=test',
  }});
  assert.equal(settings.provider,'ldap');
  const secret = 'fixture-bind-secret';
  const username = 'team-'+randomBytes(4).toString('hex');
  const email = username+'@ad.example.test';
  let userId:string|undefined;
  let groupId:string|undefined;
  try {
    await writeLdapDirectory(db,settings,secret,{operation:'user-create',name:'Проверяющий Архив',surname:'Архив',username,email});
    const account = (await readDirectory(db,settings,secret)).users.find(user=>user.email===email);
    assert.ok(account);
    userId = account.externalId;
    assert.equal(account.active,false);
    const password = 'Новый пароль — '+randomBytes(10).toString('hex');
    await t.test('LDAP diagnostics contain operation metadata only, including for a password reset',async()=>{
      const script = `
        const {Pool} = require('pg');
        const {resetLdapPassword} = require('./src/modules/directory-sync/connectors');
        const pool = new Pool({connectionString:process.env.DATABASE_URL});
        const args = JSON.parse(process.env.LDAP_TEST_RESET);
        resetLdapPassword({pool},...args).then(()=>pool.end(),()=>pool.end().then(()=>process.exitCode=1));
      `;
      const {stderr} = await promisify(execFile)(process.execPath,['--import','tsx','-e',script],{
        env:{...process.env,NODE_DEBUG:'ldapts',LDAP_TEST_RESET:JSON.stringify([settings,secret,userId,password])},
      }).catch(()=>{throw Error('LDAP diagnostic fixture failed');});
      assert.equal(/Sending message:|unicodePwd|cn=team-/i.test(stderr),false,'LDAP diagnostics must omit request contents');
      assert.equal(stderr.includes('Sending LDAP operation'),true,'LDAP diagnostics should record the operation ID');
    });
    assert.equal(await authenticateDirectory(db,settings,secret,username,password),null);
    await writeLdapDirectory(db,settings,secret,{operation:'user-update',externalId:userId,active:true});
    assert.equal(await authenticateDirectory(db,settings,secret,username,password),userId);
    const name = 'Дежурные '+username;
    await writeLdapDirectory(db,settings,secret,{operation:'group-create',name,accountName:username+'-grp'});
    const group = (await readDirectory(db,settings,secret)).groups.find(group=>group.name===name);
    assert.ok(group);
    groupId = group.externalId;
    assert.deepEqual(group.members,[]);
  } finally {
    if (groupId) await writeLdapDirectory(db,settings,secret,{operation:'group-delete',externalId:groupId});
    if (userId) await writeLdapDirectory(db,settings,secret,{operation:'user-delete',externalId:userId});
  }
});
