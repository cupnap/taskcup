import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import type {WorkflowScheme} from '@taskcup/shared';
import {Pool} from 'pg';
import {createApp} from '../src/bootstrap';
import {tokenHash} from '../src/core';
import {ApprovalPublicationWorker} from '../src/modules/workflow/approval-publication';
import {createTestServer} from './harness';
import {response} from './issues-fixture';

type StockStatus = {
  key: string; canonical_name: string; translations: WorkflowScheme['statuses'][number]['translations'];
};
type SavedWorkflow = {project_id: string; version: number; live: WorkflowScheme; draft: WorkflowScheme | null};

async function snapshot(pool: Pool) {
  const {rows: projects} = await pool.query('SELECT id,key,name FROM projects ORDER BY id');
  const {rows: workflows} = await pool.query<SavedWorkflow>('SELECT project_id,version,live,draft FROM workflow_schemes ORDER BY project_id');
  const {rows: issues} = await pool.query('SELECT id,project_id,number,status_id,title FROM issues ORDER BY id');
  return {projects, workflows, issues};
}

function addStockStatusTranslations(workflow: WorkflowScheme, stock: StockStatus[]) {
  return {...workflow, statuses: workflow.statuses.map(status => {
    const catalogue = stock.find(entry => entry.key === status.category && entry.canonical_name === status.name);
    return catalogue ? {...status, translations:{...catalogue.translations,...status.translations}} : status;
  })};
}

test('migration preserves the standard seed and a legacy work item, then opens fresh goals', async t => {
  const fixtureEnv = Object.fromEntries(
    (await readFile(join(__dirname, '../../../seed.env.example'), 'utf8')).trim().split('\n').map(line => line.split('=')),
  );
  let before: Awaited<ReturnType<typeof snapshot>>;
  let projectId: string;
  const token = randomBytes(32).toString('hex');
  const server = await createTestServer(async () => {
    const legacy = new Pool({connectionString: process.env.DATABASE_URL});
    try {
      await promisify(execFile)(process.execPath, ['--import', 'tsx', join(__dirname, '../src/seed.ts')], {
        env: {...process.env, ...fixtureEnv},
      });
      const {rows: [project]} = await legacy.query<{id: string; lead_id: string}>(
        "SELECT id,lead_id FROM projects WHERE key='MOB'",
      );
      projectId = project!.id;
      await legacy.query(`INSERT INTO permission_rules(scheme_id,action,principals)
        SELECT permission_scheme_id,'goals.follow','{}' FROM projects WHERE id=$1
        ON CONFLICT (scheme_id,action) DO UPDATE SET principals=excluded.principals`, [projectId]);
      await legacy.query(`
        INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
        SELECT $1,1,t.id,s.id,r.id,'Приёмка мобильных заявок',$2
        FROM issue_types t JOIN issue_statuses s ON s.project_id=t.project_id AND s.is_default
        JOIN project_issue_priorities r ON r.project_id=t.project_id AND r.is_default
        WHERE t.project_id=$1 AND t.is_default`, [projectId, project!.lead_id]);
      await legacy.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 day')",
        [project!.lead_id, tokenHash(token)]);
      before = await snapshot(legacy);
    } finally {
      await legacy.end();
    }
    return createApp();
  }, undefined, '3950');
  t.after(server.close);
  const {rows:stock} = await server.db.pool.query<StockStatus>(
    "SELECT key,canonical_name,translations FROM localization_stock_constants WHERE kind='status'",
  );
  assert.equal(stock.find(status => status.key === 'todo')?.translations?.en?.name, 'To Do');
  const expected = {...before!, workflows: before!.workflows.map(workflow => ({
    ...workflow, live: addStockStatusTranslations(workflow.live,stock),
    draft: workflow.draft && addStockStatusTranslations(workflow.draft,stock),
  }))};
  assert.deepEqual(await snapshot(server.db.pool), expected);
  const headers = {cookie: 'taskcup_session=' + token};
  const issue = await response<{title: string; extensions?: {goals?: unknown; category?: unknown}}>(
    await fetch(server.base + '/issues/MOB-1', {headers}), 200,
  );
  assert.equal(issue.title, 'Приёмка мобильных заявок');
  assert.equal(issue.extensions?.goals, undefined);
  assert.equal(issue.extensions?.category, undefined);
  const empty = {items: [], nextCursor: null};
  assert.deepEqual(await response(await fetch(server.base + '/projects/' + projectId! + '/goals', {headers}), 200), empty);
  const permissions = `SELECT r.action,r.principals FROM project_permission_rules r
    JOIN projects p ON p.permission_scheme_id=r.scheme_id
    WHERE p.id=$1 AND (r.action LIKE 'goals.%' OR r.action LIKE 'categories.%' OR r.action='workflow.approval.vote')
    ORDER BY r.action`;
  const current = await server.db.pool.query<{action:string;principals:string[]}>(permissions,[projectId!]);
  assert.equal(current.rowCount,8);
  assert.deepEqual(current.rows.find(grant => grant.action === 'goals.follow')?.principals,[]);
  // The old image reads this view without the new connection capability.
  const previous = new Pool({connectionString:process.env.DATABASE_URL});
  try {
    assert.deepEqual((await previous.query(permissions,[projectId!])).rows,[]);
  } finally { await previous.end(); }
});

test('publication retry migration resumes a stranded project from its saved cursor and versions', async t => {
  const server = await createTestServer(async () => {
    const app = await createApp();
    await app.get(ApprovalPublicationWorker).onModuleDestroy();
    return app;
  }, undefined, '3987', async pool => {
    const {rows: [actor]} = await pool.query<{id: string}>(`INSERT INTO users(name,email)
      VALUES('Старший диспетчер','old-approvals@example.test') RETURNING id`);
    await pool.query(`WITH target AS (
        INSERT INTO projects(key,name,lead_id) VALUES('OLDAPP','Согласование поставок',$1) RETURNING id
      )
      INSERT INTO workflow_approval_publications(id,actor_id,moves,versions,cursor,state,attempts,processed,error_code,ready_at)
      SELECT id,$1,jsonb_build_array(jsonb_build_object('projectId',id)),ARRAY[5,7],id,'failed',8,160,
        'APPROVAL_PUBLICATION_FAILED','infinity' FROM target`, [actor!.id]);
  });
  t.after(server.close);
  const {rows: [job]} = await server.db.pool.query(`SELECT state,cursor=id AS saved_cursor,
    ready_at<=clock_timestamp() AS ready,processed,versions FROM workflow_approval_publications`);
  assert.deepEqual(job, {state:'running',saved_cursor:true,ready:true,processed:160,versions:[5,7]});
});
