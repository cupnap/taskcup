import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {Pool} from 'pg';
import {migrate} from '../src/migrate';

test('SSO migrations preserve seeded users, local sessions and explicit domain routing',async ()=>{
  const original = new URL(process.env.DATABASE_URL!);
  assert.ok(original.pathname.endsWith('_test'));
  const control = new Pool({connectionString:original.href});
  const name = 'taskcup_before_sso_'+randomUUID().replaceAll('-','');
  const url = new URL(original.href);
  url.pathname = '/'+name;
  const legacy = new Pool({connectionString:url.href});
  const snapshot = async () => {
    const users = await legacy.query('SELECT id,email,name,status,password_hash,sysadmin FROM users ORDER BY id');
    const members = await legacy.query('SELECT * FROM project_members ORDER BY project_id,user_id');
    const sessions = await legacy.query('SELECT id,user_id,token_hash,expires_at FROM sessions ORDER BY id');
    return {users:users.rows,members:members.rows,sessions:sessions.rows};
  };
  try {
    await control.query('CREATE DATABASE '+name);
    await migrate(legacy,'1750');
    const env = Object.fromEntries((await readFile(join(__dirname,'../../../seed.env.example'),'utf8')).trim().split('\n').map(row=>row.split('=')));
    await promisify(execFile)(process.execPath,['--import','tsx',join(__dirname,'../src/seed.ts')],{env:{...process.env,...env,DATABASE_URL:url.href}});
    await legacy.query("INSERT INTO sessions(user_id,token_hash,expires_at) SELECT id,id::text,now()+interval '1 day' FROM users");
    assert.equal((await legacy.query("SELECT to_regclass('sso_domains') AS id")).rows[0].id,null);
    const before = await snapshot();
    assert.equal(before.users.length,4);
    assert.equal(before.members.length,8);
    await migrate(legacy,'1758');
    assert.deepEqual(await snapshot(),before);
    assert.deepEqual((await legacy.query('SELECT signup,restrict_invites FROM sso_policy')).rows,[{signup:'closed',restrict_invites:false}]);
    assert.equal((await legacy.query('SELECT 1 FROM sessions s JOIN users u ON s.user_id=u.id WHERE s.sso_provider_id IS NULL AND sso_local_allowed(u)')).rowCount,4);
    const {rows:[routed,unselected]} = await legacy.query<{id:string}>(`INSERT INTO sso_providers(name,protocol,enabled,config)
      VALUES('Старый провайдер','oidc',true,'{}'),('Без назначения','oidc',true,'{}') RETURNING id`);
    const account = before.users.find(user=>!user.sysadmin);
    await legacy.query(`INSERT INTO sso_domains(name,challenge,provider_id,verified_at,claimed)
      VALUES($1,'fixture',$2,now(),true)`,[account.email.split('@')[1],routed!.id]);
    await legacy.query(`WITH grp AS (INSERT INTO permission_groups(name) VALUES('Перенос') RETURNING id), policy AS (
      INSERT INTO sso_required_groups SELECT id FROM grp)
      INSERT INTO permission_group_members SELECT id,$1 FROM grp`,[account.id]);
    await legacy.query(`WITH added AS (INSERT INTO users(email,name) VALUES('pending@example.test','Старая регистрация') RETURNING id)
      INSERT INTO sso_signup_pending SELECT id FROM added`);
    const beforePolicy = await snapshot();
    await migrate(legacy);
    assert.deepEqual(await snapshot(),beforePolicy);
    assert.deepEqual((await legacy.query('SELECT provider_id FROM sso_policy_providers')).rows,[{provider_id:routed!.id}]);
    assert.equal((await legacy.query('SELECT block_personal_tokens FROM sso_policy')).rows[0].block_personal_tokens,false);
    assert.deepEqual((await legacy.query('SELECT sso_provider_allowed($1,$3,$4) AS selected,sso_provider_allowed($2,$3,$4) AS other',
      [routed!.id,unselected!.id,account.email,account.id])).rows,[{selected:true,other:false}]);
    assert.equal((await legacy.query("SELECT 1 FROM sso_signup_pending WHERE expires_at>now()+interval '23 hours'")).rowCount,1);
  } finally {
    await legacy.end();
    await control.query('DROP DATABASE IF EXISTS '+name+' WITH (FORCE)');
    await control.end();
  }
});
