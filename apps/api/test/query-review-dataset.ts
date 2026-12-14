import {createHash} from 'node:crypto';
import type {Pool} from 'pg';
import {seedPerfIssues} from '../src/seed-perf';
import {perfSources} from './perf-datasets';
import {disablePerfAutoAnalyze} from './perf-stats';
import {registryDataset, registryViewer, seedReviewRegistry, tableNames} from './query-registry-perf-fixture';

export const reviewRoles = ['admin', 'viewer', 'related'] as const;
export type ReviewRole = typeof reviewRoles[number];
const email = (role: ReviewRole) => role === 'related' ? 'dispatcher@example.test' : role + '@query-review.example.test';
const token = (role: ReviewRole) => createHash('sha256').update('TQL review fixture: ' + role).digest('hex');
export const reviewCookie = (role: ReviewRole) => 'taskcup_session=' + token(role);

async function seedActors(pool: Pool) {
  const actors = new Map<ReviewRole, string>();
  for (const role of reviewRoles) {
    const {rows: [actor]} = role === 'related'
      ? await pool.query<{id: string}>('SELECT id FROM users WHERE email=$1', [email(role)])
      : await pool.query<{id: string}>('INSERT INTO users(name,email,sysadmin) VALUES($1,$2,$3) RETURNING id',
        ['Проверка TQL ' + role, email(role), role === 'admin']);
    const id = actor!.id;
    actors.set(role, id);
    await pool.query(`INSERT INTO sessions(user_id,token_hash,expires_at,previous_login_at)
      VALUES($1,$2,now()+interval '3 days',now()-interval '1 year')`, [id, createHash('sha256').update(token(role)).digest('hex')]);
    if (role !== 'related') await registryViewer(pool, id, false);
  }
  const admin = actors.get('admin')!;
  const viewer = actors.get('viewer')!;
  const related = actors.get('related')!;
  await pool.query(`INSERT INTO project_members(project_id,user_id,role) SELECT id,$1,'admin' FROM projects
    ON CONFLICT(project_id,user_id) DO UPDATE SET role='admin'`, [admin]);
  await pool.query(`INSERT INTO project_members(project_id,user_id,role)
    SELECT id,$1,'viewer' FROM projects WHERE key IN ('NORTH','SOUTH','OLD')`, [viewer]);
  const {rows: [scheme]} = await pool.query<{id: string}>(
    "INSERT INTO permission_schemes(name) VALUES('Проверка TQL: автор и исполнитель') RETURNING id");
  await pool.query(`INSERT INTO permission_rules(scheme_id,action,principals)
    SELECT $1,r.action,CASE WHEN r.action='issue.view' THEN ARRAY['role:admin','author','assignee'] ELSE r.principals END
    FROM permission_rules r JOIN projects p ON p.permission_scheme_id=r.scheme_id AND p.key='VAULT'`, [scheme!.id]);
  await pool.query("UPDATE projects SET permission_scheme_id=$1 WHERE key='VAULT'", [scheme!.id]);
  await pool.query(`UPDATE issues SET author_id=CASE WHEN number%3=0 THEN $1 ELSE author_id END,
    assignee_id=CASE WHEN number%3=1 THEN $1 ELSE assignee_id END
    WHERE project_id=(SELECT id FROM projects WHERE key='VAULT')`, [related]);
  await pool.query(`UPDATE permission_levels SET principals=ARRAY['role:admin','user:'||$1::text]
    WHERE project_id=(SELECT id FROM projects WHERE key='FLEET') AND name='Склад'`, [related]);
  await pool.query(`INSERT INTO query_issue_views(user_id,issue_id,viewed_at)
    SELECT $1,id,'2025-10-10T12:00Z' FROM issues
    WHERE project_id=(SELECT id FROM projects WHERE key='FLEET') AND number<=50000 ON CONFLICT DO NOTHING`, [related]);
  await pool.query(`INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
    SELECT i.id,$1,field,old_value,new_value,'2025-10-06T09:30:00Z' FROM issues i,
      LATERAL (VALUES
        ('assigneeId',coalesce(to_jsonb(i.assignee_id),'null'::jsonb),to_jsonb($2::uuid)),
        ('statusId',to_jsonb((SELECT id FROM issue_statuses WHERE project_id=i.project_id AND position=1)),to_jsonb(i.status_id))
      ) history(field,old_value,new_value)
    WHERE i.project_id=(SELECT id FROM projects WHERE key='FLEET') AND number IN (2,3,7,9,13,17)`, [admin,related]);
}

// Match the recorded workload, including the original tied last-viewed times.
export const queryReviewDataset = {
  name: 'tqlreview',
  sources: [__filename, ...registryDataset.sources, ...perfSources],
  async build(pool: Pool) {
    await seedReviewRegistry(pool, '2026-09-10T12:00:00Z');
    await disablePerfAutoAnalyze(pool, tableNames);
    const projects = [['NORTH', 6000], ['SOUTH', 3600], ['VAULT', 800], ['OLD', 120]] as const;
    for (const [i, [key, count]] of projects.entries()) {
      await seedPerfIssues(pool, key, count, {analyze: false, fixtureClock: '2026-09-10T12:00:0' + (i + 1) + 'Z'});
    }
    await pool.query(`UPDATE issues SET deleted_at=CASE WHEN number%101=0 THEN now() END,
      archived_at=CASE WHEN number%103=0 AND number%101<>0 THEN now() END
      WHERE project_id IN (SELECT id FROM projects WHERE key IN ('FLEET','NORTH','SOUTH'))
        AND (number%101=0 OR number%103=0)`);
    await pool.query("UPDATE projects SET archived=true WHERE key='OLD'");
    await pool.query(`UPDATE issues SET number=1000000000
      WHERE project_id=(SELECT id FROM projects WHERE key='SOUTH') AND number=77`);
    await seedActors(pool);
  },
};

export const reviewKeys = 'key IN (FLEET-1, FLEET-2, FLEET-3, FLEET-4, FLEET-5, FLEET-7, FLEET-8, FLEET-9, FLEET-10, FLEET-12, FLEET-13, FLEET-16, FLEET-17, FLEET-52, FLEET-101, FLEET-103, NORTH-1, NORTH-3, SOUTH-2, SOUTH-1000000000, VAULT-1, VAULT-2, VAULT-3, VAULT-300, OLD-1)';
