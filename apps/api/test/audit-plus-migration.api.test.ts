import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {test} from 'node:test';
import {Pool} from 'pg';
import {createApp} from '../src/bootstrap';
import {migrate} from '../src/migrate';
import {seed} from '../src/seed';
import {createTestServer} from './harness';
import {response} from './issues-fixture';

async function snapshot(pool:Pool) {
  const accounts = await pool.query('SELECT id,name,email,active,sysadmin FROM users ORDER BY id');
  const projects = await pool.query('SELECT id,key,name,description,lead_id FROM projects ORDER BY id');
  const issues = await pool.query('SELECT id,project_id,title,description,type_id,status_id FROM issues ORDER BY id');
  const entries = await pool.query('SELECT id,actor_id,project_id,action,object_id,event,object_name,outcome FROM audit_entries ORDER BY id');
  return {accounts:accounts.rows,projects:projects.rows,issues:issues.rows,entries:entries.rows};
}

test('audit migration keeps the seeded projects and issues and classifies the legacy ledger at read time',async t=>{
  const config = Object.fromEntries((await readFile(resolve(__dirname,'../../../seed.env.example'),'utf8')).trim()
    .split('\n').map(line=>line.split('=')));
  for (const key of ['DEMO_ADMIN_PASSWORD','DEMO_USER_PASSWORD']) {
    const saved=process.env[key];
    process.env[key]=config[key]!;
    t.after(()=>{ if (saved===undefined) delete process.env[key]; else process.env[key]=saved; });
  }
  let legacy:Awaited<ReturnType<typeof snapshot>>|undefined;
  const f = await createTestServer(async()=>{
    const db = new Pool({connectionString:process.env.DATABASE_URL});
    try {
      await migrate(db,'3500');
      await seed(db);
      await db.query(`
        INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,description,author_id)
        SELECT p.id,1,t.id,s.id,r.id,'Проверить оплату','Историческая запись',p.lead_id FROM projects p
        JOIN issue_types t ON t.project_id=p.id AND t.is_default
        JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
        JOIN issue_priorities r ON r.is_default WHERE p.key='MOB'`);
      await db.query(`
        INSERT INTO audit_entries(actor_id,via,action,project_id,object_id,user_agent,method,route)
        SELECT i.author_id,'session','permissions.security',i.project_id,i.id,'other','PUT','/issues/:key/security'
        FROM issues i`);
      legacy = await snapshot(db);
      assert.deepEqual([legacy.accounts.length,legacy.projects.length,legacy.issues.length,legacy.entries.length],[4,2,1,1]);
    } finally {
      await db.end();
    }
    return createApp();
  });
  t.after(f.close);
  assert.deepEqual(await snapshot(f.db.pool),legacy);
  const login = await fetch(f.base+'/auth/login',{method:'POST',headers:{
    origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json',
  },body:JSON.stringify({email:'admin@taskcup.test',password:config.DEMO_ADMIN_PASSWORD})});
  await response(login,200);
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  const audit = await response<{items:{id:string;area:string;level:string}[]}>(await fetch(f.base+'/admin/audit?area=permissions',{
    headers:{cookie},
  }),200);
  assert.deepEqual(audit.items.map(({id,area,level})=>({id,area,level})),[{id:legacy!.entries[0].id,area:'permissions',level:'base'}]);
});
