import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {Pool} from 'pg';
import {Backfills} from '../src/core/backfills';
import {Database, EventBus} from '../src/core/database';
import {migrate} from '../src/migrate';
import '../src/modules/plans/dependency-index';
import {seed} from '../src/seed';

function demoSnapshot(db:Pool) {
  return db.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(u) ORDER BY id) FROM users u WHERE email LIKE '%@taskcup.test') AS people,
    (SELECT jsonb_agg(to_jsonb(p) ORDER BY id) FROM projects p WHERE key IN ('MOB','OPS')) AS projects,
    (SELECT jsonb_agg(to_jsonb(m) ORDER BY project_id,user_id) FROM project_members m) AS memberships,
    (SELECT jsonb_agg(to_jsonb(i)-'target_start'-'target_end' ORDER BY id) FROM issues i) AS issues`);
}

test('Plans migrations preserve the demo seed and existing issue dates', async t => {
  const testUrl = process.env.DATABASE_URL;
  assert.ok(testUrl && new URL(testUrl).pathname.endsWith('_test'));
  const controller = new Pool({connectionString:testUrl});
  const database = 'taskcup_case_' + randomUUID().replaceAll('-','');
  const connection = new URL(testUrl);
  connection.pathname = '/' + database;
  const db = new Pool({connectionString:connection.toString()});
  t.after(async () => {
    await db.end();
    try { await controller.query('DROP DATABASE IF EXISTS ' + database); }
    finally { await controller.end(); }
  });
  for (const name of ['DEMO_ADMIN_PASSWORD','DEMO_USER_PASSWORD']) {
    const previous = process.env[name];
    process.env[name] = randomBytes(24).toString('base64url');
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  await controller.query('CREATE DATABASE ' + database);
  await migrate(db,'3299');
  await seed(db);
  await db.query(`INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id,start_date,due_date)
    SELECT p.id,1,'Проверить температурные датчики',t.id,s.id,r.id,p.lead_id,date '2027-12-12',date '2027-12-14'
    FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
    JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
    JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default WHERE p.key='OPS'`);
  const before = (await demoSnapshot(db)).rows;
  assert.equal(before[0]?.issues?.length,1);
  await migrate(db,'3304');
  assert.deepEqual((await demoSnapshot(db)).rows,before);
  const {rows} = await db.query('SELECT target_start,target_end FROM issues');
  assert.deepEqual(rows,[{target_start:null,target_end:null}]);
  await assert.rejects(db.query("UPDATE issues SET target_start='2028-01-03',target_end='2028-01-01'"),{code:'23514'});
  await migrate(db,'3312');
  await db.query(`WITH plan AS (
      INSERT INTO plans(owner_id,name,sources,exclusions)
      SELECT author_id,'Доставка на старом плане',jsonb_build_array(jsonb_build_object('kind','project','id',project_id)),'{}'
      FROM issues RETURNING id
    ), scenario AS (
      INSERT INTO plan_scenarios(plan_id,name,is_default) SELECT id,'Основной',true FROM plan RETURNING id
    ), staged AS (
      INSERT INTO plan_drafts(scenario_id,issue_id,base,patch)
      SELECT s.id,i.id,'{"fields":{}}','{"storyPoints":8}' FROM issues i CROSS JOIN scenario s
    )
    INSERT INTO plan_draft_creates(scenario_id,project_id,author_id,issue)
    SELECT s.id,i.project_id,i.author_id,'{"title":"Подготовить новый маршрут"}' FROM issues i CROSS JOIN scenario s`);
  await migrate(db,'3313');
  const {rows:legacy} = await db.query(`SELECT d.author_id AS unknown_author,d.patch,c.author_id AS creator,c.issue
    FROM plan_drafts d JOIN plan_draft_creates c USING(scenario_id)`);
  const {rows:[seedIssue]} = await db.query('SELECT author_id FROM issues');
  assert.deepEqual(legacy,[{unknown_author:null,patch:{storyPoints:8},creator:seedIssue?.author_id,
    issue:{title:'Подготовить новый маршрут'}}]);
  assert.deepEqual((await demoSnapshot(db)).rows,before);

  // Create a blocking dependency on the old schema and confirm that the
  // backfill adds the source project without changing either endpoint.
  await db.query(`INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id)
    SELECT project_id,2,'Настроить контроль заморозки',type_id,status_id,priority_id,author_id FROM issues WHERE number=1`);
  const {rows:[link]} = await db.query(
    `INSERT INTO issue_links(source_id,target_id,kind)
     SELECT source.id,target.id,'blocks' FROM issues source JOIN issues target USING(project_id)
     WHERE source.number=1 AND target.number=2 RETURNING id,source_id,target_id,kind,rest_id`);
  await migrate(db,'3316');
  process.env.DATABASE_URL = connection.toString();
  const backfillDb = new Database(new EventBus());
  process.env.DATABASE_URL = testUrl;
  try {
    assert.equal(await new Backfills(backfillDb).step(),true);
  } finally {
    await backfillDb.pool.end();
  }
  const {rows:[indexedLink]} = await db.query('SELECT * FROM issue_links WHERE id=$1',[link!.id]);
  const {rows:[source]} = await db.query('SELECT project_id FROM issues WHERE id=$1',[link!.source_id]);
  assert.deepEqual(indexedLink,{...link,plan_source_project_id:source!.project_id});
});
