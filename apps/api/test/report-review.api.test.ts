import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import test, {type TestContext} from 'node:test';
import type {Board, BurndownReport, BurnupReport, Issue, ScopeReport, SprintReport, VelocityReport} from '@taskcup/shared';
import {migrate} from '../src/migrate';
import {issueFixture, response} from './issues-fixture';

async function fixture(t: TestContext) {
  const f = await issueFixture(t);
  const {rows:[board]} = await f.db.pool.query<{id:string}>('SELECT id FROM boards WHERE project_id=$1',[f.main.id]);
  const {rows:statuses} = await f.db.pool.query<{id:string;category:string}>(
    'SELECT id,category FROM issue_statuses WHERE project_id=$1',[f.main.id]);
  const status = new Map(statuses.map(row=>[row.category,row.id]));
  const at = (day:number,hour=12) => '2025-02-'+String(day).padStart(2,'0')+'T'+String(hour).padStart(2,'0')+':00:00.000Z';
  const issue = (title:string, options:object={}) => f.request(f.admin,f.list,'POST',{title,...options}).then(r=>response<Issue>(r,201));
  const sprint = async (name:string,start:number,end:number) => {
    const {rows:[row]} = await f.db.pool.query<{id:string}>(`
      INSERT INTO board_sprints(board_id,project_id,name,status,created_at,started_at,completed_at,start_date,end_date)
      VALUES($1,$2,$3,'completed',$4,$5,$6,$5::timestamptz::date,$6::timestamptz::date) RETURNING id`,
    [board!.id,f.main.id,name,at(1),at(start),at(end)]);
    return row!.id;
  };
  const history = (issueId:string,field:string,oldValue:unknown,newValue:unknown,day:number) =>
    f.db.pool.query('INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at) VALUES($1,$2,$3,$4,$5,$6)',
      [issueId,f.admin.id,field,JSON.stringify(oldValue),JSON.stringify(newValue),at(day)]);
  return {...f,status,issue,sprint,history,at,boardId:board!.id,url:'/boards/'+board!.id+'/reports'};
}

test('Burnup uses the rightmost board column for completion, including after a changed estimate',async t=>{
  const f=await fixture(t);
  const task=await f.issue('Проверить журнал доставки',{extensions:{storyPoints:8}});
  const sprint=await f.sprint('Монтаж оборудования',2,6);
  await f.db.pool.query(`
    UPDATE board_column_statuses SET column_id=(SELECT id FROM board_columns WHERE board_id=$1 AND NOT backlog ORDER BY position DESC LIMIT 1)
    WHERE board_id=$1 AND status_id=$2`,[f.boardId,f.status.get('in_progress')]);
  await f.db.pool.query('UPDATE issues SET created_at=$2,status_id=$3 WHERE id=$1',[task.id,f.at(1),f.status.get('in_progress')]);
  await f.db.pool.query(`
    INSERT INTO board_sprint_history(sprint_id,issue_id,entered_at,left_at,start_points,end_points,exit_outcome,done_at_exit,subtask)
    VALUES($1,$2,$3,$4,5,8,'carried_over',false,false)`,[sprint,task.id,f.at(1),f.at(6)]);
  await f.history(task.id,'storyPoints',5,8,3);
  await f.history(task.id,'statusId',f.status.get('todo'),f.status.get('in_progress'),4);
  const r=await response<BurnupReport>(await f.request(f.viewer,f.url+'?kind=burnup&sprintId='+sprint),200);
  const point=r.points.find(row=>row.at===f.at(4));
  assert.deepEqual(point,{at:f.at(4),scope:8,completed:8});
  assert.equal(r.points.at(-1)?.completed,8);
  const report = <T>(kind: string) => f.request(f.viewer,f.url+'?kind='+kind+(kind==='velocity' ? '' : '&sprintId='+sprint))
    .then(r=>response<T>(r,200));
  assert.equal((await report<BurndownReport>('burndown')).points.find(row=>row.at===f.at(4))?.remaining,0);
  assert.equal((await report<SprintReport>('sprint')).done[0]?.id,task.id);
  assert.equal((await report<VelocityReport>('velocity')).points[0]?.completed,8);
});

test('calendar reports accept a multi-year period with monthly, quarterly and yearly grouping', async t => {
  const f = await fixture(t);
  for (const [kind,interval] of [['createdResolved','month'],['averageAge','quarter'],['recentlyCreated','year']]) {
    const r = await f.request(f.viewer,f.url+'?kind='+kind+'&interval='+interval+'&from=2023-01-01&to=2025-12-31');
    t.diagnostic(kind+' '+interval+' 3 years → '+r.status+' '+(await r.text()).slice(0,160));
    assert.equal(r.status,200);
  }
});

test('calendar reports enforce each grouping limit at the inclusive boundary', async t => {
  const f = await fixture(t);
  const cases = {day: 300, week: 1750, month: 7500, quarter: 22500, year: 36500};
  const start = Date.parse('1915-01-01');
  for (const [interval, days] of Object.entries(cases)) {
    for (const [length, expected] of [[days, 200], [days+1, 400]] as const) {
      const end = new Date(start+(length-1)*86_400_000).toISOString().slice(0,10);
      await response(await f.request(f.viewer, f.url+'?kind=timeSince&interval='+interval+'&from=1915-01-01&to='+end), expected);
    }
  }
});

test('hidden and missing report subjects give identical 404 responses', async t => {
  const f = await fixture(t);
  const {rows:[type]} = await f.db.pool.query<{id: string}>('SELECT id FROM issue_types WHERE project_id=$1 AND epic',[f.main.id]);
  const epic = await f.issue('Закрытый эпик перевозок',{typeId:type!.id});
  await f.db.pool.query(`WITH level AS (
    INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Договоры перевозчиков',ARRAY['role:admin']) RETURNING id
  ) UPDATE issues SET security_level_id=level.id FROM level WHERE issues.id=$2`,[f.main.id,epic.id]);
  const filter = await response<{id: string}>(await f.request(f.admin,'/query/filters','POST',
    {name:'Личные перевозки',q:'project = SHIP'}),201);
  for (const [query,id] of [
    ['?kind=epicReport&epicId=',epic.id],
    ['?kind=epicBurndown&epicId=',epic.id],
    ['?kind=groupBy&field=status&epicId=',epic.id],
    ['?kind=groupBy&field=status&filterId=',filter.id],
    ['?kind=createdResolved&from=2025-01-01&to=2025-01-31&filterId=',filter.id],
  ]) {
    const hidden = await response(await f.request(f.viewer,f.url+query+id),404);
    const missing = await response(await f.request(f.viewer,f.url+query+randomUUID()),404);
    assert.deepEqual(hidden,missing,query);
    await response(await f.request(f.admin,f.url+query+id),200);
    await response(await f.request(f.admin,f.url+query+'мусор'),400);
  }
});

test('Burnup and the release forecast use the board estimate and the sprint guideline pauses on non-working days', async t => {
  const f = await fixture(t);
  const boardPath = '/boards/' + f.boardId;
  const {name,version,swimlanes,columns} = await response<Board>(await f.request(f.admin,boardPath),200);
  await response(await f.request(f.admin,boardPath,'PATCH',{name,version,swimlanes,columns,presentation:{
    estimation:{mode:'originalEstimate'},
    calendar:{timeZone:'Europe/Athens',weekdays:[1,2,3,4,5],holidays:['2025-02-10']},
  }}),200);
  const task = await f.issue('Проверить отгрузку и принять работы');
  const sprint = await f.sprint('Отгрузка в феврале',7,12);
  const release = await response<{id: string}>(await f.request(f.admin,'/projects/'+f.main.id+'/versions','POST',
    {name:'Партия 14',startDate:'2025-02-07'}),201);
  await f.db.pool.query('UPDATE issues SET created_at=$2,worklog_original=7200,story_points=3 WHERE id=$1',[task.id,f.at(6)]);
  await f.db.pool.query("INSERT INTO release_issue_versions(project_id,issue_id,field,version_id) VALUES ($1,$2,'fixVersions',$3)",
    [f.main.id,task.id,release.id]);
  await f.db.pool.query(`
    INSERT INTO board_sprint_history(sprint_id,issue_id,entered_at,left_at,start_points,end_points,exit_outcome,done_at_exit,subtask)
    VALUES($1,$2,$3,$4,3,3,'carried_over',false,false)`,[sprint,task.id,f.at(6),f.at(12)]);
  await f.history(task.id,'originalEstimate',3600,7200,11);
  const burnup = await response<BurnupReport>(await f.request(f.viewer,f.url+'?kind=burnup&sprintId='+sprint),200);
  assert.equal(burnup.estimation,'originalEstimate');
  assert.deepEqual([burnup.points[0]?.scope,burnup.points.at(-1)?.scope],[3600,7200]);
  const guide = new Map(burnup.guideline.map(({at,completed})=>[at,completed]));
  const saturday = guide.get('2025-02-07T22:00:00.000Z');
  const tuesday = guide.get('2025-02-10T22:00:00.000Z');
  assert.ok(saturday && saturday < 3600);
  assert.equal(saturday,tuesday);
  assert.equal(burnup.guideline.at(-1)?.completed,3600);
  const path = f.url+'?kind=versionReport&versionId='+release.id;
  const report = await response<ScopeReport>(await f.request(f.viewer,path),200);
  assert.equal(report.estimation,'originalEstimate');
  assert.equal(report.timeZone,'Europe/Athens');
  assert.equal(report.totals.scope,7200);
  assert.equal(report.points[0]?.scope,3600);
  assert.equal((await response<ScopeReport>(await f.request(f.viewer,path+'&unit=points'),200)).totals.scope,3);
});

test('2902 migration permits writes to issue history',async t=>{
  const f=await fixture(t);
  const item=await f.issue('Принять счёт за техосмотр');
  const migration=await readFile(__dirname+'/../migrations/report/2902_report_scope_history.sql','utf8');
  const ddl=await f.db.pool.connect();
  const writer=await f.db.pool.connect();
  const indexes = ['report_fix_version_before','report_fix_version_after','report_epic_parent_before','report_epic_parent_after'];
  try {
    for (const index of indexes) await ddl.query('DROP INDEX CONCURRENTLY '+index);
    await ddl.query('DROP FUNCTION report_version_snapshot(jsonb)');
    await ddl.query('BEGIN');
    await ddl.query(migration);
    const {rows}=await ddl.query(`
      SELECT mode,granted FROM pg_locks WHERE pid=pg_backend_pid()
        AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND relation='issue_history'::regclass`);
    t.diagnostic(JSON.stringify(rows));
    await writer.query('BEGIN');
    await writer.query("SET LOCAL lock_timeout='200ms'");
    const write = await writer.query(`
      INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value)
      VALUES($1,$2,'labels','[]'::jsonb,'["маршрут"]'::jsonb)`, [item.id,f.admin.id]);
    assert.equal(write.rowCount,1);
    t.diagnostic('Concurrent write succeeded');
  } finally {
    await writer.query('ROLLBACK');
    await ddl.query('ROLLBACK');
    writer.release();
    ddl.release();
  }
  await f.db.pool.query("DELETE FROM taskcup_migrations WHERE name ~ '^290[24567]_report_'");
  await migrate(f.db.pool, undefined, {maintenance: true});
  const {rows} = await f.db.pool.query<{name: string}>(`
    SELECT indexrelid::regclass::text AS name FROM pg_index
    WHERE indrelid='issue_history'::regclass AND indisvalid AND indexrelid::regclass::text=ANY($1::text[])
    ORDER BY name`, [indexes]);
  assert.deepEqual(rows.map(({name}) => name),indexes.sort());
});

