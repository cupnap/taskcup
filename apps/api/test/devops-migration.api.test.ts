import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {Pool} from 'pg';
import {createApp} from '../src/bootstrap';
import {tokenHash} from '../src/core';
import {settleBackfills} from '../src/core/backfills';
import {migrate} from '../src/migrate';
import {response} from './issues-fixture';

async function snapshot(pool:Pool) {
  const projections = [
    'SELECT id,email,name,sysadmin FROM users ORDER BY id',
    'SELECT id,key,name,description,lead_id FROM projects ORDER BY id',
    'SELECT id,project_id,number,title,type_id,status_id,priority_id,author_id FROM issues ORDER BY id',
    'SELECT id,issue_id,field,old_value,new_value FROM issue_history ORDER BY id',
    'SELECT id,project_id,name,released,archived FROM release_versions ORDER BY id',
    'SELECT project_id,issue_id,field,version_id FROM release_issue_versions ORDER BY issue_id,version_id',
    'SELECT id,name,provider,base_url FROM vcs_connections ORDER BY id',
    'SELECT id,connection_id,external_id,path,url FROM vcs_repositories ORDER BY id',
    'SELECT issue_id,item_id,kind,matched_project_id FROM vcs_issue_links ORDER BY issue_id,item_id',
  ];
  const result = [];
  for (const sql of projections) result.push((await pool.query(sql)).rows);
  return result;
}

async function exercisePendingUpgrade(pool:Pool,connectionString:string,issue:{id:string;project_id:string;author_id:string}) {
  const previousUrl = process.env.DATABASE_URL;
  const previousOrigin = process.env.APP_ORIGIN;
  const lock = await pool.connect();
  try {
    await lock.query('BEGIN');
    await lock.query("SELECT FROM core_backfills WHERE name IN ('devops.issue_evidence','devops.jira_issue_ids') FOR UPDATE");
    process.env.DATABASE_URL = connectionString;
    process.env.APP_ORIGIN = 'http://taskcup.test';
    const app = await createApp();
    try {
      await app.listen(0,'127.0.0.1');
      const base = (await app.getUrl())+'/api';
      const token = randomBytes(32).toString('hex');
      await pool.query(`INSERT INTO sessions(user_id,token_hash,expires_at)
        SELECT id,$1,now()+interval '1 day' FROM users WHERE email='vera@taskcup.test'`,[tokenHash(token)]);
      const request = (path:string) => fetch(base+path,{headers:{cookie:'taskcup_session='+token}});
      const jiraId = () => request('/issues/MOB-1/devops/jira-id').then(result=>response<{id:string}>(result,200));
      const ids = await Promise.all([jiraId(),jiraId()]);
      assert.match(ids[0]!.id,/^[1-9][0-9]+$/);
      assert.deepEqual(ids[0],ids[1],'concurrent reads of an unassigned issue must return the same numeric ID');
      const missing = await response(await request('/issues/MOB-99999/devops/jira-id'),404);
      assert.deepEqual(await response(await request('/issues/MOB-2/devops/jira-id'),404),missing);
      assert.equal((await pool.query(`SELECT FROM devops_jira_issue_ids n JOIN issues i ON i.id=n.issue_id
        WHERE i.project_id=$1 AND i.number=2`,[issue.project_id])).rowCount,0);
      async function matches(predicate:string,keys:string[]) {
        const q = 'project = MOB AND '+predicate;
        const result = await response<{items:{key:string}[]}>(await request('/query/search?'+new URLSearchParams({q})),200);
        assert.deepEqual(result.items.map(item=>item.key),keys);
      }
      await matches('development[builds].passing = 1',['MOB-1']);
      await matches('development[builds].status IN (passed)',[]);
      await pool.query("DELETE FROM devops_records WHERE external_id='legacy-failed'");
      await matches('development[builds].status IN (passed) ORDER BY development[builds].status',['MOB-1']);
      await pool.query(`WITH live AS (
        INSERT INTO devops_records(project_id,publisher_id,provider,pipeline_id,external_id,kind,revision,last_updated,status,item)
        VALUES($1,$2,'jenkins','mobile','live','build',1,now(),'successful','{"displayName":"Новая сборка во время заполнения"}')
        RETURNING id
      ) INSERT INTO devops_issue_links(record_id,issue_id) SELECT id,$3 FROM live`,[issue.project_id,issue.author_id,issue.id]);
      await matches('development[builds].passing = 2 ORDER BY development[builds].passing',['MOB-1']);
      await pool.query("DELETE FROM devops_records WHERE external_id='live'");
      return ids[0]!.id;
    } finally {
      await app.close();
    }
  } finally {
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    if (previousOrigin === undefined) delete process.env.APP_ORIGIN;
    else process.env.APP_ORIGIN = previousOrigin;
    try {
      await lock.query('ROLLBACK');
    } finally {
      lock.release();
    }
  }
}

test('DevOps upgrades the demo seed and projects existing CI evidence and Jira IDs in background portions', async ()=>{
  const server = new URL(process.env.DATABASE_URL!);
  assert.ok(server.pathname.endsWith('_test'));
  const admin = new Pool({connectionString:server.href});
  const name = 'taskcup_case_'+randomUUID().replaceAll('-','');
  server.pathname = '/'+name;
  const pool = new Pool({connectionString:server.href});
  try {
    await admin.query('CREATE DATABASE '+name);
    await migrate(pool,'3250');
    await promisify(execFile)('pnpm',['run','seed'],{
      cwd:join(__dirname,'..'),timeout:30000,
      env:{...process.env,DATABASE_URL:server.href,DEMO_ADMIN_PASSWORD:'test-admin-password',DEMO_USER_PASSWORD:'test-user-password'},
    });
    const {rows:[issue]} = await pool.query<{id:string;project_id:string;author_id:string}>(`
      INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id)
      SELECT p.id,1,'Исправить время открытия мобильного кабинета',t.id,s.id,r.id,p.lead_id
      FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
      JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
      JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default WHERE p.key='MOB'
      RETURNING id,project_id,author_id`);
    assert.ok(issue);
    await pool.query(`WITH private AS (
      INSERT INTO permission_levels(project_id,name,principals)
      VALUES($1,'Диагностика платёжного шлюза',ARRAY['role:admin']) RETURNING id
    ) INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id,security_level_id)
      SELECT i.project_id,2,'Закрытая диагностика',i.type_id,i.status_id,i.priority_id,i.author_id,private.id
      FROM issues i CROSS JOIN private WHERE i.id=$2`,[issue.project_id,issue.id]);
    await pool.query(`INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value)
      VALUES($1,$2,'title','"Открытие кабинета"','"Исправить время открытия мобильного кабинета"')`,[issue.id,issue.author_id]);
    await pool.query(`WITH version AS (
      INSERT INTO release_versions(project_id,name,position) VALUES($1,'Мобильный кабинет 1.4',1) RETURNING id
    ) INSERT INTO release_issue_versions(project_id,issue_id,field,version_id)
      SELECT $1,$2,'fixVersions',id FROM version`,[issue.project_id,issue.id]);
    await pool.query(`WITH connection AS (
      INSERT INTO vcs_connections(name,provider,base_url) VALUES('GitLab мобильной команды','gitlab','https://gitlab.example.test') RETURNING id
    ), repository AS (
      INSERT INTO vcs_repositories(connection_id,external_id,name,path,url)
      SELECT id,'10','Мобильный кабинет','mobile/app','https://gitlab.example.test/mobile/app' FROM connection RETURNING id
    ), mapping AS (
      INSERT INTO vcs_repository_projects(repository_id,project_id) SELECT id,$1 FROM repository
    ), commit AS (
      INSERT INTO vcs_items(repository_id,kind,external_id,title,url,happened_at,observed_at)
      SELECT id,'commit','bb123','MOB-1 Исправить открытие кабинета','https://gitlab.example.test/mobile/app/-/commit/bb123',
        timestamptz '2025-04-17 11:00Z',statement_timestamp() FROM repository RETURNING id,kind
    ) INSERT INTO vcs_issue_links(issue_id,item_id,kind,matched_project_id) SELECT $2,id,kind,$1 FROM commit`,[issue.project_id,issue.id]);
    const before = await snapshot(pool);
    assert.equal(before[1]?.length,2);
    assert.equal(before[8]?.length,1);
    const {rows:[old]} = await pool.query<{installed:boolean}>("SELECT to_regclass('devops_records') IS NOT NULL AS installed");
    assert.equal(old?.installed,false);

    await migrate(pool,'3261');
    await pool.query(`WITH build AS (
      INSERT INTO devops_records(project_id,publisher_id,provider,pipeline_id,external_id,kind,revision,last_updated,status,item)
      VALUES($1,$2,'jenkins','mobile','v1','build',9,now(),'successful','{"displayName":"Сборка мобильного кабинета"}'),
        ($1,$2,'jenkins','mobile','legacy-failed','build',1,now(),'failed','{"displayName":"Ошибки при сборке мобильного кабинета"}')
      RETURNING id
    ) INSERT INTO devops_issue_links(record_id,issue_id) SELECT id,$3 FROM build`,[issue.project_id,issue.author_id,issue.id]);
    await pool.query(`INSERT INTO devops_records(project_id,publisher_id,provider,pipeline_id,external_id,kind,revision,last_updated,status,item)
      SELECT $1,$2,'jenkins','mobile',n::text,'build',1,now()-n*interval '1 day',
        CASE WHEN n%5=0 THEN 'failed' ELSE 'successful' END,jsonb_build_object('displayName','Сборка кабинета №'||n)
      FROM generate_series(1,1005) n`,[issue.project_id,issue.author_id]);
    await migrate(pool);
    await migrate(pool);
    assert.deepEqual(await snapshot(pool),before);
    const queued = await pool.query<{projected:boolean;assigned:boolean}>(`
      SELECT (SELECT evidence_projected FROM devops_records WHERE external_id='v1') AS projected,
        EXISTS(SELECT FROM devops_jira_issue_ids WHERE issue_id=$1) AS assigned`,[issue.id]);
    assert.deepEqual(queued.rows,[{projected:false,assigned:false}],'schema migration must leave both legacy projections for the worker');
    const assigned = await exercisePendingUpgrade(pool,server.href,issue);
    await Promise.all([settleBackfills(pool),settleBackfills(pool)]);
    const {rows:[compatibilityId]} = await pool.query<{id:string}>(
      'SELECT jira_id::text AS id FROM devops_jira_issue_ids WHERE issue_id=$1',[issue.id]);
    assert.equal(compatibilityId?.id,assigned);
    const {rows:[jobs]} = await pool.query<{settled:number}>(
      "SELECT count(*)::int AS settled FROM core_backfills WHERE name LIKE 'devops.%' AND last_id IS NOT NULL AND completed_at IS NOT NULL");
    assert.equal(jobs?.settled,2);
    assert.equal((await pool.query(`SELECT FROM issues i WHERE NOT EXISTS (
      SELECT FROM devops_jira_issue_ids n WHERE n.issue_id=i.id)`)).rowCount,0);
    const {rows:[migrated]} = await pool.query<{installed:boolean}>("SELECT to_regclass('devops_records') IS NOT NULL AS installed");
    assert.equal(migrated?.installed,true);
    const {rows:[storage]} = await pool.query<{records:number;links:number;remaining:number}>(`
      SELECT (SELECT count(*)::int FROM devops_records) AS records,(SELECT count(*)::int FROM devops_issue_links) AS links,
        (SELECT count(*)::int FROM devops_records WHERE NOT evidence_projected) AS remaining`);
    assert.deepEqual(storage,{records:1006,links:1,remaining:0});
    const {rows:[evidence]} = await pool.query<{total:string}>(
      "SELECT total FROM devops_issue_evidence WHERE metric='build:successful' AND project_id=$1 AND issue_id=$2",
      [issue.project_id,issue.id],
    );
    assert.equal(evidence?.total,'1');
    const {rows:[index]} = await pool.query<{indisvalid:boolean}>(
      "SELECT indisvalid FROM pg_index WHERE indexrelid=to_regclass('vcs_issue_links_project_code')");
    assert.equal(index?.indisvalid,true);
    const added = await pool.query(`INSERT INTO vcs_connections(name,provider,base_url)
      VALUES('Gitea мобильной команды','gitea','https://git.example.test/api/v1'),
        ('Bitbucket Data Center','bitbucket-dc','https://stash.example.test')`);
    assert.equal(added.rowCount,2);
  } finally {
    await pool.end();
    try {
      await admin.query('DROP DATABASE IF EXISTS '+name+' WITH (FORCE)');
    } finally {
      await admin.end();
    }
  }
});
