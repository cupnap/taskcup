import assert from 'node:assert/strict';
import test from 'node:test';
import type {Issue, QueryIssue} from '@taskcup/shared';
import {AccessService, visibleIssues} from '../src/core';
import {QueryService} from '../src/modules/query';
import {issueFixture, response} from './issues-fixture';

const names = ['Рейс «Север»', 'Рейс «Юг»', 'Рейс «Запад»'];
const fields = ['fixVersion', 'component', 'sprint'] as const;
const literal = (value: string) => JSON.stringify(value);

test('project pruning is a superset for seeded key, name, case and ID collisions', async t => {
  const f = await issueFixture(t);
  const {pool} = f.db;
  const projects = [f.main, await f.project('NORTH'), await f.project('SOUTH'), await f.project('DEPOT', f.outsider)];
  const firstIds = new Map<typeof fields[number], string>();
  await pool.query(`INSERT INTO project_members(project_id,user_id,role)
    SELECT id,$1,'viewer' FROM projects WHERE key IN ('NORTH','SOUTH')`, [f.viewer.id]);
  for (const [index, project] of projects.entries()) {
    const author = index === 3 ? f.outsider : f.admin;
    const path = '/projects/' + project.id;
    const {rows: [board]} = await pool.query<{id: string}>('SELECT id FROM boards WHERE project_id=$1', [project.id]);
    const slug = names[index % names.length]!;
    const catalogueName = (field: typeof fields[number]) => index === 1 ? firstIds.get(field)!.toUpperCase() : slug;
    const {id: version} = await response<{id: string}>(await f.request(author, path + '/versions', 'POST',
      {name: catalogueName('fixVersion')}), 201);
    const {rows: [component]} = await pool.query<{id: string}>(
      'INSERT INTO project_components(project_id,name) VALUES($1,$2) RETURNING id', [project.id, catalogueName('component')]);
    const {id: sprint} = await response<{id: string}>(
      await f.request(author, '/boards/' + board!.id + '/sprints', 'POST', {name: catalogueName('sprint')}), 201);
    if (!index) {
      firstIds.set('fixVersion', version);
      firstIds.set('component', component!.id);
      firstIds.set('sprint', sprint);
    }
    const issue = await response<Issue>(await f.request(author, path + '/issues', 'POST', {
      title: 'Проверить «накладные» на станции ' + index, extensions: {fixVersions: [version]},
    }), 201);
    await pool.query('INSERT INTO issue_components(project_id,issue_id,component_id) VALUES($1,$2,$3)',
      [project.id, issue.id, component!.id]);
    await pool.query('INSERT INTO board_sprint_history(sprint_id,issue_id,entered_at) VALUES($1,$2,now())', [sprint, issue.id]);
  }
  const access = f.app.get(AccessService);
  const actor = await access.authenticate(f.viewer.cookie, false);
  assert.ok(actor);
  const visible = visibleIssues(access, actor);
  assert.ok(visible.projectSql);
  const partitions = {sql: visible.projectSql, values: visible.values};
  const query = f.app.get(QueryService);
  let seed = 0x7d867b;
  const random = (size: number) => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return (seed >>> 11) % size;
  };
  for (const mode of ['stale', 'fresh'] as const) {
    for (let trial = 0; trial < 8; trial++) {
      const key = projects[random(projects.length)]!.key;
      const collision = projects.find(project => project.key !== key && project.key !== 'DEPOT')!;
      const name = trial % 2 ? key.toLowerCase() : key;
      await pool.query('UPDATE projects SET name=$1 WHERE id=$2', [name, collision.id]);
      if (mode === 'fresh') await pool.query('ANALYZE projects, issues, board_sprint_history, release_issue_versions, issue_components');
      const operand = literal(trial % 3 ? name : key);
      const other = literal(projects[random(projects.length)]!.id.toUpperCase());
      const field = fields[trial % fields.length]!;
      const value = literal((trial % 2 ? firstIds.get(field)! : names[random(2) * 2]!).toUpperCase());
      const ids = projects.filter(project => project.key !== 'DEPOT').map(project => literal(project.id.toUpperCase()));
      for (const where of [
        'project != ' + operand,
        'NOT (project = ' + operand + ')',
        'project NOT IN (' + operand + ', ' + other + ')',
        'NOT (project = ' + operand + ' OR ' + field + ' = ' + value + ')',
        '(project = ' + other + ' OR ' + field + ' != ' + value + ') AND NOT project = ' + operand,
        'project IN (' + ids.join(', ') + ')',
        'project IN (' + ids.join(', ') + ') AND globalText ~ "накладные"',
      ]) {
        const q = where + ' ORDER BY rank';
        const matches: string[] = await query.matchSnapshot(actor, async (client, prepare): Promise<string[]> => {
          const plan = await prepare(q);
          const preliminary = plan.selectProjects(partitions);
          const {rows: candidates} = await client.query<{id: string}>(preliminary.sql, preliminary.values);
          const allowed = new Set(candidates.map(({id}) => id));
          const {rows} = await client.query<{id: string; project_id: string}>(plan.selectMatches('i.id,i.project_id'), plan.values);
          assert.ok(rows.every(row => allowed.has(row.project_id)), q + ' in ' + mode);
          return rows.map(({id}) => id).sort();
        });
        const page = await response<{items: QueryIssue[]; count: number}>(
          await f.request(f.viewer, '/query/search?' + new URLSearchParams({q})), 200);
        assert.equal(page.count, matches.length, q);
        assert.deepEqual(page.items.map(({id}) => id).sort(), matches, q);
      }
      await pool.query('UPDATE projects SET name=$1 WHERE id=$2', ['Терминал ' + collision.key, collision.id]);
    }
  }
});
