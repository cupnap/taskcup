import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import type {Issue, Page, QueryIssue, TimelineSnapshot} from '@taskcup/shared';
import type {Pool} from 'pg';
import {sessionCookie, tokenHash} from '../src/core';
import {seedPerfIssues} from '../src/seed-perf';
import {createTestServer} from './harness';
import {perfIssues, perfProject} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const issueCount = 200_000;
const completedSprints = 20_000;
const stories = 8192;
const subtasks = 1024;
const highestLevel = 8;
const rootStatusName = 'Оценка программы логистики';
const tables = ['issues', 'issue_links', 'board_sprints', 'board_sprint_history', 'query_documents', 'query_document_issue_rows'];
const warmup = 10;
const samples = 50;
const fixture = perfIssues('ROADMAP', issueCount);
const dataset = {
  ...fixture,
  name: 'timelinehistory' + issueCount,
  sources: [...fixture.sources, __filename],
  async build(pool: Pool) {
    await disablePerfAutoAnalyze(pool, tables);
    for (let target = 20_000; target <= issueCount; target += 20_000)
      await seedPerfIssues(pool, 'ROADMAP', target, {analyze: false});
    const {id, lastNumber} = await perfProject(pool, 'ROADMAP');
    await seedHierarchy(pool, id, lastNumber);
    await seedSprintHistory(pool, id, lastNumber);
  },
};

function highestNumber(lastNumber: number) {
  return lastNumber - stories - highestLevel + 1;
}

async function seedHierarchy(pool: Pool, projectId: string, lastNumber: number) {
  await pool.query(`
    UPDATE issues i SET type_id=t.id,title='Перевод складов на единый учёт',due_date=NULL
    FROM issue_types t WHERE i.project_id=$1 AND i.number=$2 AND t.project_id=$1 AND t.epic`, [projectId, lastNumber]);
  await pool.query(`
    UPDATE issues i SET parent_id=parent.id,due_date=date '2027-01-01'+i.number%90,
      start_date=date '2027-01-01'+i.number%90-7
    FROM issues parent WHERE i.project_id=$1 AND parent.project_id=$1
      AND parent.number=$2 AND i.number BETWEEN $2-$3::integer AND $2-1`, [projectId, lastNumber, stories]);
  await pool.query(`
    INSERT INTO issue_links(source_id,target_id,kind)
    SELECT source.id,target.id,'blocks' FROM issues source
    JOIN issues target ON target.project_id=source.project_id AND target.number=source.number-1
    WHERE source.project_id=$1 AND source.number BETWEEN $2::integer-120 AND $2-1`, [projectId, lastNumber]);
  await pool.query(`
    INSERT INTO issue_hierarchy_levels(level,name)
    SELECT level,'Этап программы ' || level FROM generate_series(2,$1::int) level`, [highestLevel]);
  await pool.query(`
    WITH added AS (
      INSERT INTO issue_type_catalogue(name,position,level,hierarchy_override)
      SELECT 'Этап программы ' || level,10+level,'standard',level
      FROM generate_series(2,$2::int) level
      RETURNING id,name,position
    )
    INSERT INTO issue_types(project_id,name,position,catalogue_id)
    SELECT $1,name,position,id FROM added`, [projectId, highestLevel]);
  await pool.query(`
    UPDATE issues i SET type_id=t.id,title=t.name,parent_id=parent.id,due_date=NULL
    FROM issue_types t
    LEFT JOIN issues parent ON parent.project_id=$1 AND parent.number=$2::integer-t.hierarchy_level
      AND t.hierarchy_level<$3
    WHERE i.project_id=$1 AND t.project_id=$1 AND t.hierarchy_level BETWEEN 2 AND $3
      AND i.number=$2-t.hierarchy_level+1`, [projectId, lastNumber - stories, highestLevel]);
  await pool.query(`
    UPDATE issues SET parent_id=(SELECT id FROM issues WHERE project_id=$1 AND number=$2::integer-$3::integer-1)
    WHERE project_id=$1 AND number=$2`, [projectId, lastNumber, stories]);
  const rootNumber = highestNumber(lastNumber);
  await pool.query(`
    WITH status AS (
      INSERT INTO issue_statuses(project_id,name,category,position)
      VALUES ($1,$3,'in_progress',100) RETURNING id
    )
    UPDATE issues SET status_id=status.id FROM status WHERE project_id=$1 AND number=$2`,
  [projectId, rootNumber, rootStatusName]);
  await pool.query(`
    UPDATE issues i SET type_id=t.id,parent_id=parent.id
    FROM issue_types t JOIN issues parent ON parent.project_id=t.project_id
    WHERE i.project_id=$1 AND t.project_id=$1 AND t.subtask
      AND i.number BETWEEN $3::integer-$4::integer AND $3-1 AND parent.number=$2::integer+(i.number-$3)`,
  [projectId, lastNumber, rootNumber, subtasks]);
}

async function seedSprintHistory(pool: Pool, projectId: string, lastNumber: number) {
  const {rows:[board]} = await pool.query<{id:string}>(`
    SELECT id FROM boards WHERE project_id=$1 AND kind='scrum' ORDER BY id LIMIT 1`, [projectId]);
  assert.ok(board);
  const {rows:archive} = await pool.query<{id:string}>(`
    WITH inserted AS (
      INSERT INTO board_sprints(project_id,board_id,name,status,start_date,end_date,started_at,completed_at)
      SELECT $1,$2,'Архив поставок № '||n,'completed',week_start,week_start+13,week_start,week_start+13
      FROM generate_series(1,$3::int) n
      CROSS JOIN LATERAL (SELECT date '2027-03-01'-14*(($3-n)/20) AS week_start) dates
      RETURNING id,start_date
    )
    SELECT id FROM inserted ORDER BY start_date,id`, [projectId, board.id, completedSprints]);
  const archivedIds = archive.map(row => row.id);
  for (let first = 1; first <= lastNumber - 40; first += 20_000) {
    await pool.query(`
      INSERT INTO board_sprint_history(project_id,issue_id,sprint_id,entered_at,left_at,exit_outcome,done_at_exit)
      SELECT i.project_id,i.id,s.id,s.started_at,s.completed_at,
        CASE WHEN status.category='done' THEN 'done_at_completion' ELSE 'carried_over' END,
        status.category='done'
      FROM issues i JOIN issue_types t ON t.id=i.type_id AND t.hierarchy_level=0
      JOIN issue_statuses status ON status.id=i.status_id
      JOIN board_sprints s ON s.id=($4::uuid[])[1+(i.number % cardinality($4::uuid[]))]
      WHERE i.project_id=$1 AND i.number BETWEEN $2 AND $3`,
    [projectId, first, Math.min(first + 19_999, lastNumber - 40), archivedIds]);
  }
  await pool.query(`
    INSERT INTO board_sprint_history(project_id,issue_id,sprint_id,entered_at,left_at,exit_outcome,done_at_exit)
    SELECT i.project_id,i.id,s.id,s.started_at,s.completed_at,'carried_over',false
    FROM issues i CROSS JOIN board_sprints s
    WHERE i.project_id=$1 AND i.number BETWEEN $2::integer-39 AND $2-1 AND s.id=ANY($3::uuid[])`,
  [projectId, lastNumber, archivedIds.slice(-64)]);
  const {rows:[active]} = await pool.query<{id:string}>(`
    INSERT INTO board_sprints(project_id,board_id,name,status,start_date,end_date,started_at)
    VALUES ($1,$2,'Майские поставки','active','2027-05-03','2027-05-16','2027-05-03') RETURNING id`,
  [projectId, board.id]);
  await pool.query('UPDATE issues SET board_sprint_id=$3 WHERE project_id=$1 AND number=$2::integer-2',
    [projectId, lastNumber, active!.id]);
}

async function measure(task: () => Promise<void>) {
  const timings: number[] = [];
  for (let index = 0; index < warmup + samples; index++) {
    const start = performance.now();
    await task();
    if (index >= warmup) timings.push(performance.now() - start);
  }
  return timings.sort((a, b) => a - b)[Math.ceil(samples * 0.95) - 1]!;
}

for (const mode of perfStatsModes()) test('Timeline on 200,000 issues, ten hierarchy levels and 20,000 archived sprints with ' + mode + ' statistics', async t => {
  for (let run = 1; run <= 3; run++) {
    await t.test('run ' + run, async t => {
      const {base, db, close} = await createTestServer(undefined, dataset);
      try {
        const project = await perfProject(db.pool, 'ROADMAP');
        assert.equal(project.lastNumber, issueCount);
        const {rows:[data]} = await db.pool.query<{depth:number; sprints:number; memberships:number; rootStatus:string}>(`
          WITH RECURSIVE chain AS (
            SELECT id,parent_id,1 AS depth FROM issues WHERE project_id=$1 AND number=$2::integer-1
            UNION ALL SELECT p.id,p.parent_id,c.depth+1 FROM chain c JOIN issues p ON p.id=c.parent_id
          )
          SELECT max(depth) AS depth,(SELECT count(*)::int FROM board_sprints WHERE project_id=$1) AS sprints,
            (SELECT count(*)::int FROM board_sprint_history WHERE project_id=$1) AS memberships,
            (SELECT id FROM issue_statuses WHERE project_id=$1 AND name=$3) AS "rootStatus"
          FROM chain`, [project.id, highestNumber(issueCount), rootStatusName]);
        assert.ok(data);
        assert.equal(data.depth, 10);
        assert.equal(data.sprints, completedSprints + 1);
        assert.ok(data.memberships >= issueCount);
        assert.ok(data.rootStatus);
        t.diagnostic(`${issueCount} issues, ${data.depth} levels, ${data.sprints} sprints, ${data.memberships} sprint memberships`);
        await analyzePerfTables(db.pool, mode, tables);
        const token = randomBytes(32).toString('hex');
        await db.pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",
          [project.ownerId, tokenHash(token)]);
        const headers = {cookie: sessionCookie + '=' + token};
        const route = base + '/projects/' + project.id;
        const get = async <T>(url: string) => {
          const response = await fetch(url, {headers});
          assert.equal(response.status, 200, response.ok ? undefined : await response.text());
          return await response.json() as T;
        };
        const march = '/timeline?limit=50&from=2027-03-01&to=2027-03-31&scheduleBySprint=true';
        const may = '/timeline?limit=50&from=2027-05-01&to=2027-05-31&scheduleBySprint=true';
        const timeline = (path: string) => get<TimelineSnapshot>(route + path);
        const page = await timeline(march);
        const [epic, retained, active] = page.items;
        assert.ok(epic && retained && active);
        const firstPage = await measure(async () => {
          const inWindow = await timeline(march);
          assert.equal(inWindow.items.length, 50);
          assert.equal(inWindow.items[0]?.progress.total, stories + subtasks);
          assert.equal(inWindow.items[0]?.rolledUpEnd, '2027-05-16');
          assert.ok(inWindow.dependencies.length > 40);
          const history = inWindow.items[1]!;
          assert.deepEqual(history.sprintDates, {startDate:'2027-03-01', endDate:'2027-03-14'});
          assert.ok(inWindow.sprints.some(sprint => sprint.id === history.sprintId));
          assert.equal(inWindow.sprints.some(sprint => sprint.id === active.sprintId), false);
        });
        const sprintHistory = await measure(async () => {
          const outOfWindow = await timeline(may);
          assert.deepEqual(outOfWindow.items[1]?.sprintDates, retained.sprintDates);
          assert.deepEqual(outOfWindow.items[2]?.sprintDates, {startDate:'2027-05-03', endDate:'2027-05-16'});
          assert.deepEqual(outOfWindow.sprints.map(sprint => sprint.id), [active.sprintId]);
        });
        const filtered = await measure(async () => {
          const matches = await timeline(march + '&completed=false&label=' + encodeURIComponent('доставка'));
          assert.equal(matches.items.length, 50);
          assert.ok(matches.nextCursor);
        });
        const epicFilter = await measure(async () => {
          const matches = await timeline(march + '&epicId=' + epic.id);
          assert.equal(matches.items.length, 50);
          assert.equal(matches.items[0]?.id, epic.id);
        });
        const highestAncestor = await measure(async () => {
          const matches = await timeline(march + '&level=' + highestLevel + '&statusId=' + data.rootStatus);
          const highest = matches.items.find(row => row.number === highestNumber(issueCount));
          assert.ok(highest);
          assert.equal(highest.hierarchyLevel, highestLevel);
          assert.equal(highest.progress.total, stories + subtasks + highestLevel - 1);
          assert.equal(highest.rolledUpEnd, '2027-05-16');
        });
        const cursor = await measure(async () => {
          const next = await timeline(march + '&cursor=' + encodeURIComponent(page.nextCursor!));
          assert.equal(next.items.length, 50);
          assert.ok(next.items[0]!.number < page.items.at(-1)!.number);
        });
        const list = await measure(async () => assert.equal((await get<Page<Issue>>(route + '/issues?limit=50')).items.length, 50));
        const searchUrl = base + '/query/search?' + new URLSearchParams({q: 'project = ROADMAP ORDER BY rank DESC', limit:'50'});
        const search = await measure(async () => {
          const matches = await get<Page<QueryIssue>>(searchUrl);
          assert.equal(matches.items.length, 50);
          assert.ok(matches.nextCursor);
        });
        const card = await measure(async () => {
          const issue = await get<Issue>(base + '/issues/ROADMAP-' + issueCount);
          assert.equal(issue.id, epic.id);
        });
        const pages = {firstPage, sprintHistory, filtered, epicFilter, highestAncestor, cursor, list, search};
        t.diagnostic('p95 ms (50 samples) ' + Object.entries({...pages, card})
          .map(([name, value]) => name + '=' + value.toFixed(2)).join(', '));
        for (const [name, p95] of Object.entries(pages)) assert.ok(p95 < 300, name + ' p95 must be below 300 ms');
        assert.ok(card < 100, 'Issue card p95 must be below 100 ms');
      } finally {
        await close();
      }
    });
  }
});
