import assert from 'node:assert/strict';
import {maintenanceTransaction} from '../src/core/transaction-settings';
import type {issueFixture} from './issues-fixture';
import {disablePerfAutoAnalyze} from './perf-stats';

export const homeFeedTables = ['projects', 'project_members', 'project_goals', 'goal_status_updates',
  'goal_project_followers', 'goal_followers', 'goal_home_projects',
  'goal_home_project_updates', 'goal_home_project_followers', 'goal_home_project_access'];

export async function seedHomeFeed(f: Awaited<ReturnType<typeof issueFixture>>) {
  const {pool} = f.db;
  await disablePerfAutoAnalyze(pool, homeFeedTables);
  const {rows: projects} = await pool.query<{id: string; n: number}>(`
    INSERT INTO projects(key,name,lead_id)
    SELECT 'HF'||n,'Направление снабжения '||n,$1 FROM generate_series(1,90) n
    RETURNING id,substr(key,3)::int AS n`, [f.viewer.id]);
  const visibleProjects = projects.filter(project => project.n <= 60).map(project => project.id);
  const revokedProjects = projects.filter(project => project.n > 60).map(project => project.id);
  await pool.query(`INSERT INTO project_members(project_id,user_id,role)
    SELECT id,$2,'viewer' FROM unnest($1::uuid[]) id`, [visibleProjects, f.viewer.id]);
  await pool.query(`INSERT INTO project_goals(project_id,name,owner_id)
    SELECT p.id,'Цель '||p.n||'.'||g,$2 FROM unnest($1::uuid[],$3::int[]) p(id,n) CROSS JOIN generate_series(1,8) g`,
  [projects.map(project => project.id), f.viewer.id, projects.map(project => project.n)]);
  const {rows: [subscriptions]} = await pool.query<{projects: number; goals: number}>(`
    SELECT (SELECT count(*)::int FROM goal_project_followers WHERE user_id=$1 AND project_id=ANY($2::uuid[])) AS projects,
      (SELECT count(*)::int FROM goal_followers WHERE user_id=$1) AS goals`,
  [f.viewer.id, projects.map(project => project.id)]);
  assert.deepEqual(subscriptions, {projects: 90, goals: 720});

  const timestamp = new Date();
  const authors = [f.admin.id, f.member.id, f.viewer.id, f.outsider.id];
  // Busy and quiet streams, with recent updates in revoked projects and
  // timestamp ties spanning both kinds of feed item.
  for (let first = 1; first <= 600_000; first += 100_000) {
    await maintenanceTransaction(pool,client=>client.query(`WITH goals AS (
        SELECT array_agg(id ORDER BY project_id,name) ids,array_agg(project_id ORDER BY project_id,name) project_ids
        FROM project_goals WHERE owner_id=$1
      )
      INSERT INTO goal_status_updates(project_id,goal_id,author_id,status,body,created_at)
      SELECT goals.project_ids[k],CASE WHEN n%3=0 THEN NULL ELSE goals.ids[k] END,($2::uuid[])[1+n%cardinality($2::uuid[])],
        (ARRAY['on_track','at_risk','off_track','achieved'])[1+n%4],'Отчёт о поставках '||n,
        $6::timestamptz-(n/100)*interval '1 hour'+CASE WHEN goals.project_ids[k]=ANY($5::uuid[]) THEN interval '30 days' ELSE interval '0' END
      FROM goals,generate_series($3::int,$4::int) n,
        LATERAL (SELECT 1+floor(cardinality(goals.ids)*power(((n*2654435761::bigint)%4294967296)/4294967296.0,3))::int AS k) pick`,
    [f.viewer.id, authors, first, first + 99_999, revokedProjects, timestamp]));
  }

  const {rows: homes} = await pool.query<{id: string; restricted: boolean}>(`
    INSERT INTO goal_home_projects(name,owner_id,restricted)
    SELECT 'Программа '||n,$1,n%3=0 FROM generate_series(1,80) n RETURNING id,restricted`, [f.admin.id]);
  const homeIds = homes.map(home => home.id);
  const restrictedHomeIds = homes.filter(home => home.restricted).map(home => home.id);
  const grantedHomeIds = restrictedHomeIds.slice(0, 10);
  const visibleHomeIds = homes.filter(home => !home.restricted).map(home => home.id).concat(grantedHomeIds);
  await pool.query(`INSERT INTO goal_home_project_access(home_project_id,user_id,level)
    SELECT id,$2,'view' FROM unnest($1::uuid[]) id`, [grantedHomeIds, f.viewer.id]);
  await pool.query(`INSERT INTO goal_home_project_followers(home_project_id,user_id)
    SELECT id,$2 FROM unnest($1::uuid[]) id`, [homeIds, f.viewer.id]);
  for (let first = 1; first <= 400_000; first += 100_000) {
    await maintenanceTransaction(pool,client=>client.query(`INSERT INTO goal_home_project_updates(home_project_id,author_id,status,body,created_at)
      SELECT CASE n WHEN 1 THEN $6::uuid WHEN 2 THEN $7::uuid
          ELSE ($1::uuid[])[1+floor(80*power(((n*40503::bigint)%65536)/65536.0,2))::int] END,($2::uuid[])[1+n%cardinality($2::uuid[])],
        (ARRAY['on_track','at_risk','off_track'])[1+n%3],'Сводка программы '||n,
        $5::timestamptz+CASE n WHEN 1 THEN interval '1 day' WHEN 2 THEN interval '2 days' ELSE -(n/100)*interval '1 hour' END
      FROM generate_series($3::int,$4::int) n`,
    [homeIds, authors, first, first + 99_999, timestamp, grantedHomeIds[0], restrictedHomeIds[10]]));
  }

  const {rows: expected} = await pool.query<{id: string; homeProject: boolean}>(`
    SELECT id,"homeProject" FROM (
      SELECT id,created_at,false AS "homeProject" FROM goal_status_updates WHERE project_id=ANY($1::uuid[])
      UNION ALL
      SELECT id,created_at,true FROM goal_home_project_updates WHERE home_project_id=ANY($2::uuid[])
    ) allowed ORDER BY created_at DESC,id DESC LIMIT 100`, [visibleProjects, visibleHomeIds]);
  assert.ok(expected.some(update => update.homeProject));
  assert.ok(expected.some(update => !update.homeProject));
  return {expected, grantedHomeId: grantedHomeIds[0], visibleStreams: visibleProjects.length * 9 + visibleHomeIds.length};
}
