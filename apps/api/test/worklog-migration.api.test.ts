import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomBytes, randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {Pool} from 'pg';
import {createApp} from '../src/bootstrap';
import {tokenHash} from '../src/core';
import {Backfills, settleBackfills} from '../src/core/backfills';
import {migrate} from '../src/migrate';
import {completeMigrationBackfills} from './backfill-fixture';
import {createTestServer} from './harness';
import {rejected, response} from './issues-fixture';

const snapshot = (db: Pool) => db.query(`
  SELECT p.id,p.key,p.name,p.lead_id,
    (SELECT jsonb_agg(jsonb_build_object('target_start',NULL::date,'target_end',NULL::date,'security_scope_xid',NULL::text,'external_author',NULL::text) || to_jsonb(i)-ARRAY['worklog_original','worklog_remaining','worklog_spent','worklog_ratio','worklog_spent_initialized',
      'attachment_count','attachments_count','team_id','archived_at','trash_root','trash_parent_id',
      'status_category_changed_at','query_status_entered_at','query_status_dates_copied','rest_id',
      'form_count','open_form_count','submitted_form_count','locked_form_count',
      'external_link_count','linked_design_count','linked_page_count'] ORDER BY i.number)
      FROM issues i WHERE i.project_id=p.id) AS issues,
    (SELECT jsonb_agg(jsonb_build_object('external_author',NULL::text) || to_jsonb(h)-ARRAY['worklog_restriction','archive_job_id','reference_project_id','visibility_kind','visibility_target','visibility_project_id','next_visibility_kind','next_visibility_target','next_visibility_project_id'] ORDER BY h.id) FROM issue_history h
       JOIN issues i ON i.id=h.issue_id WHERE i.project_id=p.id) AS history
  FROM projects p ORDER BY p.key`).then(result => result.rows);

test('real demo seed and existing public and restricted time survive the worklog upgrades', async () => {
  const url = new URL(process.env.DATABASE_URL!);
  assert.ok(url.pathname.endsWith('_test'));
  const admin = new Pool({connectionString: url.toString()});
  const name = 'taskcup_case_' + randomUUID().replaceAll('-', '');
  url.pathname = '/' + name;
  const db = new Pool({connectionString: url.toString()});
  try {
    await admin.query('CREATE DATABASE ' + name);
    await migrate(db, '1900');
    await promisify(execFile)('pnpm', ['run', 'seed'], {
      cwd: join(__dirname, '..'), timeout: 15_000,
      env: {...process.env, DATABASE_URL: url.toString(), DEMO_ADMIN_PASSWORD: 'test-admin-password',
        DEMO_USER_PASSWORD: 'test-user-password'},
    });
    const {rows: [issue]} = await db.query<{id: string; author_id: string}>(`
      INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,description,author_id)
      SELECT p.id,1,t.id,s.id,r.id,'Согласовать график приёмки','Проверить заявку на ночную смену',p.lead_id
      FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
      JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
      CROSS JOIN issue_priorities r WHERE p.key='MOB' AND r.is_default RETURNING id,author_id`);
    await db.query(`INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value)
      VALUES($1,$2,'title','"График приёмки"','"Согласовать график приёмки"')`, [issue!.id, issue!.author_id]);
    await db.query('INSERT INTO issue_comments(issue_id,author_id,body) VALUES($1,$2,$3)',
      [issue!.id,issue!.author_id,'Уточнить список допущенных перевозчиков']);
    const commentsBefore = await db.query('SELECT id,issue_id,author_id,body,body_doc FROM issue_comments');
    const before = await snapshot(db);
    assert.equal(before.length, 2);
    assert.equal((await db.query<{relation: string | null}>("SELECT to_regclass('worklog_entries') AS relation")).rows[0]?.relation, null);
    await migrate(db, '1902');
    assert.deepEqual(await snapshot(db), before);
    assert.equal((await db.query('SELECT 1 FROM worklog_entries UNION ALL SELECT 1 FROM worklog_estimates')).rowCount, 0);
    const {rows: [child]} = await db.query<{id: string}>(`
      INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,parent_id)
      SELECT i.project_id,2,t.id,i.status_id,i.priority_id,'Уточнить часы ночной смены',i.author_id,i.id
      FROM issues i JOIN issue_types t ON t.project_id=i.project_id AND t.subtask WHERE i.id=$1
      RETURNING id`, [issue!.id]);
    await db.query(`INSERT INTO worklog_estimates(issue_id,original_seconds,remaining_seconds)
      VALUES($1,21600,18000),($2,10800,5400)`, [issue!.id, child!.id]);
    await db.query(`INSERT INTO worklog_entries(issue_id,author_id,seconds,started_at,comment,restriction)
      VALUES($1,$3,3600,'2026-11-23T08:30:00Z','Пересчитали коробки',NULL),
            ($2,$3,5400,'2026-11-24T07:30:00Z','Закрытая сверка','role:admin')`,
    [issue!.id, child!.id, issue!.author_id]);
    const prior = await snapshot(db);
    const worklogsBefore = await db.query('SELECT id,issue_id,author_id,seconds,started_at,comment,restriction FROM worklog_entries ORDER BY started_at');
    await migrate(db,'2756');
    const {rows:[beforeBackfill]} = await db.query<{pending:number}>(
      'SELECT count(*)::int AS pending FROM issues WHERE rest_id IS NULL');
    assert.equal(beforeBackfill?.pending,2,'the metadata migration leaves existing rows for the batch backfill');
    const insertion = await db.connect();
    try {
      await insertion.query('BEGIN');
      const {rows:[created]} = await insertion.query<{rest_id:string}>(`
        INSERT INTO issue_comments(issue_id,author_id,body)
        VALUES ($1,$2,'Комментарий во время обновления') RETURNING rest_id::text`,[issue!.id,issue!.author_id]);
      assert.match(created!.rest_id,/^[1-9]\d*$/);
    } finally {
      await insertion.query('ROLLBACK');
      insertion.release();
    }
    const {rows:[assigned]} = await db.query<{rest_id:string}>(
      'UPDATE issues SET rest_id=DEFAULT WHERE id=$1 RETURNING rest_id::text',[issue!.id]);
    await migrate(db);
    assert.equal((await db.query(`SELECT FROM issues
      WHERE (external_link_count,linked_design_count,linked_page_count) IS DISTINCT FROM (0,0,0)`)).rowCount,0);
    const {rows:[unfilled]} = await db.query<{rest_id:string|null}>(
      'SELECT rest_id::text FROM issues WHERE id=$1',[child!.id]);
    assert.equal(unfilled?.rest_id,null,'the migration leaves numeric IDs for the background worker');
    assert.deepEqual((await db.query(
      'SELECT count(project_id)::int AS "filledProjects" FROM worklog_entries',
    )).rows, [{filledProjects: 0}]);
    const detailChecks = ['issue_comments_editor_id_fkey','issue_comments_properties_check',
      'worklog_entries_editor_id_fkey','worklog_entries_properties_check'];
    const unvalidated = () => db.query(
      'SELECT conname FROM pg_constraint WHERE conname=ANY($1::text[]) AND NOT convalidated', [detailChecks]);
    assert.equal((await unvalidated()).rowCount,detailChecks.length);
    await settleBackfills(db);
    assert.equal((await unvalidated()).rowCount,0);
    const {rows:[continued]} = await db.query<{rest_id:string}>('SELECT rest_id::text FROM issues WHERE id=$1',[issue!.id]);
    assert.deepEqual(continued,assigned,'a resumed backfill preserves IDs already assigned');
    assert.deepEqual((await db.query('SELECT id,issue_id,author_id,body,body_doc FROM issue_comments')).rows,commentsBefore.rows);
    assert.deepEqual((await db.query('SELECT visibility_kind,editor_id,properties FROM issue_comments')).rows,
      [{visibility_kind:'public',editor_id:null,properties:{}}]);
    assert.deepEqual((await db.query(
      'SELECT id,issue_id,author_id,seconds,started_at,comment,restriction FROM worklog_entries ORDER BY started_at',
    )).rows,worklogsBefore.rows);
    assert.deepEqual((await db.query('SELECT comment_doc,editor_id,properties FROM worklog_entries ORDER BY started_at')).rows,
      worklogsBefore.rows.map(() => ({comment_doc:null,editor_id:null,properties:{}})));
    assert.deepEqual(await snapshot(db), prior);
    await completeMigrationBackfills(url);
    assert.deepEqual(await snapshot(db), prior);
    for (const table of ['projects','issues','issue_comments','worklog_entries']) {
      const {rows:[ids]} = await db.query<{total:number;mapped:number}>(
        'SELECT count(*)::int AS total,count(DISTINCT rest_id)::int AS mapped FROM ' + table,
      );
      assert.ok(ids && ids.total > 0);
      assert.equal(ids.mapped,ids.total,table + ' has stable numeric IDs for pre-existing rows');
      const {rows:[column]} = await db.query<{attidentity:string; attnotnull:boolean; defaultValue:string}>(`
        SELECT a.attidentity,a.attnotnull,pg_get_expr(d.adbin,d.adrelid) AS "defaultValue"
        FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
        WHERE a.attrelid=$1::regclass AND a.attname='rest_id'`, [table]);
      assert.equal(column?.attidentity, '', table + ' uses a metadata-only column with a separate sequence');
      assert.equal(column.attnotnull,true,table + ' requires IDs after the finalizer');
      assert.match(column.defaultValue, /^nextval\(/);
      const {rows:[index]} = await db.query('SELECT indisunique,indisvalid FROM pg_index WHERE indexrelid=to_regclass($1)',
        [table + '_rest_id_key']);
      assert.deepEqual(index, {indisunique:true,indisvalid:true});
    }

    assert.deepEqual((await db.query('SELECT attachment_count FROM issues ORDER BY number')).rows,
      [{attachment_count: 0}, {attachment_count: 0}]);
    assert.deepEqual((await db.query(`
      SELECT worklog_original,worklog_remaining,worklog_spent,worklog_ratio
      FROM issues WHERE id IN ($1,$2) ORDER BY number`, [issue!.id, child!.id])).rows, [
      {worklog_original: 21600, worklog_remaining: 18000, worklog_spent: '3600', worklog_ratio: '16'},
      {worklog_original: 10800, worklog_remaining: 5400, worklog_spent: '5400', worklog_ratio: '50'},
    ]);
    assert.deepEqual((await db.query(`
      SELECT issue_id,child_count,original_seconds,remaining_seconds,spent_seconds
      FROM worklog_subtask_totals WHERE issue_id=$1`, [issue!.id])).rows, [
      {issue_id: issue!.id, child_count: '1', original_seconds: '10800', remaining_seconds: '5400', spent_seconds: '5400'},
    ]);
    assert.deepEqual((await db.query(
      'SELECT enabled,hours_per_day::float8 AS hours,days_per_week::float8 AS days,format,default_unit FROM worklog_settings',
    )).rows, [{enabled: true, hours: 8, days: 5, format: 'pretty', default_unit: 'minute'}]);
    assert.equal((await db.query('SELECT 1 FROM worklog_entries UNION ALL SELECT 1 FROM worklog_estimates')).rowCount, 4);
  } finally {
    await db.end();
    await admin.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)');
    await admin.end();
  }
});

test('Jira REST and Agile issue stable numeric IDs while an upgrade has pending backfills',async t => {
  const token = randomBytes(32).toString('hex');
  const outsiderToken = randomBytes(32).toString('hex');
  let peer:Awaited<ReturnType<typeof createApp>> | undefined;
  let worklogId = '';
  let unassignedWorklogId = '';
  const server = await createTestServer(async () => {
    const legacy = new Pool({connectionString:process.env.DATABASE_URL});
    try {
      const {rows:[owner]} = await legacy.query<{id:string}>(`
        INSERT INTO users(name,email) VALUES('Лид ночной смены','lead@example.test') RETURNING id`);
      await legacy.query(`
        INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 day')`,
      [owner!.id,tokenHash(token)]);
      await legacy.query(`WITH outsider AS (
        INSERT INTO users(name,email) VALUES('Перевозчик другой смены','outsider@example.test') RETURNING id
      ) INSERT INTO sessions(user_id,token_hash,expires_at) SELECT id,$1,now()+interval '1 day' FROM outsider`,
      [tokenHash(outsiderToken)]);
      const {rows:[project]} = await legacy.query<{id:string}>(`
        INSERT INTO projects(key,name,lead_id) VALUES('SHIFT','Ночная приёмка',$1) RETURNING id`,[owner!.id]);
      await legacy.query("INSERT INTO project_members VALUES($1,$2,'admin')",[project!.id,owner!.id]);
      const {rows:[issue,linked]} = await legacy.query<{id:string}>(`
        INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
        SELECT p.id,n,t.id,s.id,r.id,'Проверить накладные ночной смены №'||n,p.lead_id
        FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
        JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
        JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default
        CROSS JOIN generate_series(1,2) n WHERE p.id=$1 ORDER BY n RETURNING id`,
      [project!.id]);
      await legacy.query("INSERT INTO issue_links(source_id,target_id,kind) VALUES($1,$2,'blocks')",[issue!.id,linked!.id]);
      await legacy.query(`INSERT INTO board_sprints(project_id,board_id,name)
        SELECT project_id,id,'Закрытие перевалочной ведомости' FROM boards
        WHERE project_id=$1 AND kind='scrum'`,[project!.id]);
      const {rows:[entry,unassigned]} = await legacy.query<{id:string}>(`
        INSERT INTO worklog_entries(issue_id,author_id,seconds,started_at,comment,updated_at)
        VALUES($1,$2,3600,'2026-11-23T08:30:00Z','Сверка накладных',now()-interval '3 minutes'),
          ($1,$2,900,'2026-11-23T10:30:00Z','Отменённая сверка',now()) RETURNING id`,[issue!.id,owner!.id]);
      await legacy.query(`
        INSERT INTO worklog_entries(issue_id,author_id,seconds,started_at,comment,updated_at)
        SELECT $1,$2,900+(n%10)*60,now()-interval '2 minutes','Сверка накладной №'||n,now()-interval '2 minutes'
        FROM generate_series(1,1001) n`,[linked!.id,owner!.id]);
      await legacy.query(`
        INSERT INTO issue_comments(issue_id,author_id,body)
        SELECT $1,$2,'Результат сверки поставки №'||n FROM generate_series(1,270) n`,[issue!.id,owner!.id]);
      worklogId = entry!.id;
      unassignedWorklogId = unassigned!.id;
    } finally {
      await legacy.end();
    }
    const app = await createApp();
    await app.get(Backfills).onModuleDestroy();
    return app;
  },undefined,'2752');
  t.after(async ()=>{
    try { await peer?.close(); } finally { await server.close(); }
  });
  peer = await createApp();
  await peer.get(Backfills).onModuleDestroy();
  await peer.listen(0,'127.0.0.1');
  const peerOrigin = await peer.getUrl();

  const request = (path:string,method = 'GET',session:string|null = token,base=server.base) => fetch(new URL(path,base),{
    method,headers:{...(session && {cookie:'taskcup_session='+session}),
      origin:'http://taskcup.test','x-taskcup-request':'1'},
  });
  const nativeIssue = '/api/issues/SHIFT-1';
  const jiraIssue = '/rest/api/3/issue/SHIFT-1';
  await rejected(await request(jiraIssue,'GET',null),401,'UNAUTHENTICATED');
  assert.equal((await server.db.pool.query('SELECT FROM issues WHERE rest_id IS NOT NULL')).rowCount,0);
  const issuePath = jiraIssue+'?fields=summary,project,issuelinks';
  type IssueResult = {id:string;key:string;fields:{project:{id:string};issuelinks:{id:string;outwardIssue:{id:string}}[]}};
  const getIssue = async (path:string,base?:string) => {
    const result = await request(path,'GET',token,base);
    const body = await response<IssueResult>(result,200);
    assert.equal(result.headers.get('Retry-After'),null);
    return body;
  };
  const [early,concurrent] = await Promise.all([getIssue(issuePath),getIssue(issuePath,peerOrigin)]);
  assert.deepEqual(concurrent,early);
  assert.equal(early.key,'SHIFT-1');
  assert.equal(early.fields.issuelinks.length,1);
  const link = early.fields.issuelinks[0]!;
  for (const id of [early.id,early.fields.project.id,link.id,link.outwardIssue.id]) assert.match(id,/^[1-9]\d*$/);
  const numericIssue = '/rest/api/3/issue/'+early.id+'?fields=summary,project,issuelinks';
  assert.deepEqual(await getIssue(numericIssue),early);
  assert.deepEqual(await response(await request(numericIssue,'GET',outsiderToken),404),
    await response(await request('/rest/api/3/issue/SHIFT-999','GET',outsiderToken),404));
  const boardPath = '/rest/agile/1.0/board?type=scrum';
  const board = (await response<{values:{id:number}[]}>(await request(boardPath),200)).values[0]!;
  assert.ok(Number.isInteger(board.id) && board.id>0);
  const sprintPath = '/rest/agile/1.0/board/'+board.id+'/sprint';
  const sprint = (await response<{values:{id:number;originBoardId:number}[]}>(await request(sprintPath),200)).values[0]!;
  assert.ok(Number.isInteger(sprint.id) && sprint.id>0);
  assert.equal(sprint.originBoardId,board.id);
  await rejected(await request('/rest/agile/1.0/board/invalid'),400,'INVALID_INPUT');
  const searchPath = '/rest/api/3/search?fields=summary&jql='+encodeURIComponent('project = SHIFT ORDER BY key');
  const search = async () => (await response<{issues:{id:string}[]}>(await request(searchPath),200)).issues.map(({id})=>id);
  assert.deepEqual(await search(),[early.id,link.outwardIssue.id]);
  const commentsPath = jiraIssue+'/comment?maxResults=1';
  const comment = (await response<{comments:{id:string}[]}>(await request(commentsPath),200)).comments[0]!;
  assert.match(comment.id,/^[1-9]\d*$/);
  await response(await request(nativeIssue+'/worklogs/'+unassignedWorklogId,'DELETE'),204);
  const {rows:[unassignedTombstone]} = await server.db.pool.query<{rest_id:string}>('SELECT rest_id::text FROM worklog_tombstones');
  assert.match(unassignedTombstone?.rest_id ?? '',/^[1-9]\d*$/);
  const updatedPath = '/rest/api/3/worklog/updated?since=0';
  type SyncPage = {values:{worklogId:number}[];nextPage?:string;lastPage:boolean};
  const updated = (await response<SyncPage>(await request(updatedPath),200));
  assert.equal(updated.values.length,1000);
  assert.ok(updated.nextPage);
  const [worklog] = updated.values;
  assert.ok(worklog && Number.isInteger(worklog.worklogId) && worklog.worklogId>0);
  await response(await request('/rest/api/3/serverInfo'),200);
  await response(await request(nativeIssue),200);
  assert.equal((await server.db.pool.query("SELECT FROM core_backfills WHERE completed_at IS NULL AND name NOT LIKE 'rest.%'")).rowCount!>0,true);

  const fill = server.app.get(Backfills);
  const mappedComments = async () => (await server.db.pool.query<{count:number}>(
    'SELECT count(DISTINCT rest_id)::int AS count FROM issue_comments')).rows[0]!.count;
  for (let attempt=0;attempt<30 && await mappedComments()===1;attempt++)
    await fill.step();
  assert.equal(await mappedComments(),257,'one portion leaves the remaining comments for a later worker');
  const embedded = await response<{fields:{comment:{comments:{id:string}[]}}}>(await request(jiraIssue+'?fields=comment'),200);
  assert.equal(embedded.fields.comment.comments[0]?.id,comment.id);
  await settleBackfills(server.db.pool);
  assert.equal(await mappedComments(),270,'a new worker instance resumes from the committed cursor');
  assert.deepEqual(await getIssue(numericIssue),early);
  assert.deepEqual(await search(),[early.id,link.outwardIssue.id]);
  assert.deepEqual((await response<{values:unknown[]}>(await request(boardPath),200)).values,[board]);
  assert.deepEqual((await response<{values:unknown[]}>(await request(sprintPath),200)).values,[sprint]);
  assert.deepEqual((await response<{comments:unknown[]}>(await request(commentsPath),200)).comments,[comment]);
  assert.deepEqual((await response<SyncPage>(await request(updatedPath),200)).values,updated.values);
  const next = new URL(updated.nextPage);
  const continuation = await response<SyncPage>(await request(next.pathname+next.search),200);
  assert.equal(continuation.lastPage,true);
  assert.equal(continuation.values.length,2);
  assert.equal(new Set([...updated.values,...continuation.values].map(({worklogId})=>worklogId)).size,1002);
  await response(await request(nativeIssue+'/worklogs/'+worklogId,'DELETE'),204);
  const {rows:tombstones} = await server.db.pool.query<{rest_id:string}>('SELECT rest_id::text FROM worklog_tombstones ORDER BY rest_id::bigint');
  assert.deepEqual(tombstones,[unassignedTombstone,{rest_id:String(worklog.worklogId)}]);
});
