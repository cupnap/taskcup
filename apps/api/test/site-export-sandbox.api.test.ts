import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { verify } from 'argon2';
import { Pool } from 'pg';
import { loginProofSecret, SecretStore } from '../src/modules/secrets';
import { sanitizeSandbox } from '../tools/site-backup/sandbox';
import { issueFixture, response } from './issues-fixture';

test('sandbox rebuilds a fresh site with synthetic identities and content, while preserving issue relationships', async t => {
  const adminUrl = process.env.DATABASE_URL!;
  assert.ok(new URL(adminUrl).pathname.endsWith('_test'));
  const attachments = await mkdtemp(join(tmpdir(),'sandbox-source-'));
  const previous = process.env.ATTACHMENTS_DIR;
  process.env.ATTACHMENTS_DIR = attachments;
  t.after(async () => {
    if (previous === undefined) delete process.env.ATTACHMENTS_DIR;
    else process.env.ATTACHMENTS_DIR = previous;
    await rm(attachments,{recursive:true,force:true});
  });
  const f = await issueFixture(t);
  const secret = 'Личное дело – Медицинские данные 2024, '+randomUUID();
  const first = await response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{title:secret}),201);
  const second = await response<{id:string}>(await f.request(f.admin,f.list,'POST',{title:'Дежурство в филиале'}),201);
  await f.db.pool.query('UPDATE issues SET description=$1,parent_id=$2 WHERE id=$3',[secret,first.id,second.id]);
  await f.db.pool.query('INSERT INTO issue_links(source_id,target_id,kind) VALUES($1,$2,\'blocks\')',[first.id,second.id]);
  await f.db.pool.query('UPDATE projects SET description=$1 WHERE id=$2',[secret,f.main.id]);
  await response(await f.request(f.member,'/profile/tokens','POST',{name:secret,scopes:['read']}),201);
  await response(await f.request(f.admin,'/issues/'+first.key+'/comments','POST',{body:secret}),201);
  const document = new FormData();
  document.append('file',new Blob([secret],{type:'text/plain'}),'Закрытый акт.txt');
  await response(await fetch(f.base+'/issues/'+first.key+'/attachments',{
    method:'POST',headers:{cookie:f.admin.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'},body:document,
  }),201);
  await f.db.transaction(({client})=>f.app.get(SecretStore).put(client,{namespace:'sandbox-fixture',reference:'private'},secret));
  const admin = new Pool({connectionString:adminUrl});
  const name = 'taskcup_sandbox_'+randomUUID().replaceAll('-','');
  const targetUrl = new URL(adminUrl);
  targetUrl.pathname = '/'+name;
  const target = new Pool({connectionString:targetUrl.href});
  t.after(async () => {
    await target.end();
    await admin.query('DROP DATABASE IF EXISTS '+name+' WITH (FORCE)');
    await admin.end();
  });
  await admin.query('CREATE DATABASE '+name);
  const credentials = {email:'responsable@sandbox.example.test', password:'isolated delegate: crocodile keyboard starfish 091'};
  await sanitizeSandbox(f.db.pool,target,credentials);
  const users = (await target.query('SELECT id,email,password_hash,sysadmin FROM users')).rows;
  assert.equal(users.length,1);
  assert.equal(users[0].email,credentials.email);
  assert.equal(users[0].sysadmin,true);
  assert.ok(![f.admin.id,f.member.id,f.outsider.id].includes(users[0].id));
  assert.ok(await verify(users[0].password_hash,credentials.password));
  const issues = (await target.query(`SELECT i.id,i.number,i.title,i.description,i.author_id,i.parent_id,p.key,p.description AS project_description
    FROM issues i JOIN projects p ON p.id=i.project_id ORDER BY i.number`)).rows;
  assert.equal(issues.length,2);
  assert.equal(issues[1].parent_id,issues[0].id);
  assert.equal(issues[0].author_id,users[0].id);
  assert.match(issues[0].key,/^SB\d+$/);
  assert.notEqual(issues[0].id,first.id);
  assert.notEqual(issues[1].id,second.id);
  assert.ok(!JSON.stringify(issues).includes(secret));
  assert.deepEqual((await target.query('SELECT source_id,target_id,kind FROM issue_links')).rows,
    [{source_id:issues[0].id,target_id:issues[1].id,kind:'blocks'}]);
  for (const table of ['api_tokens','sessions','issue_attachments','issue_comments','outbox_events']) {
    assert.equal((await target.query('SELECT 1 FROM '+table+' LIMIT 1')).rowCount,0,table);
  }
  assert.deepEqual((await target.query('SELECT namespace,reference FROM integration_secrets')).rows,[loginProofSecret]);
  const secrets=f.app.get(SecretStore);
  const sandboxKey=await secrets.read(target,loginProofSecret);
  assert.ok(sandboxKey);
  assert.notEqual(sandboxKey,await secrets.read(f.db.pool,loginProofSecret));
  assert.equal((await target.query('SELECT 1 FROM site_export_sandbox WHERE singleton')).rowCount,1);
  await assert.rejects(sanitizeSandbox(f.db.pool,target,credentials), /fresh/i);
  assert.equal((await target.query('SELECT 1 FROM issues')).rowCount,2);
});
