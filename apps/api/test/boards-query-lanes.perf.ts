import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Board, BoardIssue, BoardLane, BoardOverview, Page} from '@taskcup/shared';
import type {TestDataset} from './harness';
import {issueFixture, response} from './issues-fixture';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const statsTables = ['issues', 'query_document_issue_rows', 'board_column_statuses'] as const;
const dataset: TestDataset = {
  name: 'querylanes200k',
  sources: [__filename],
  async build(pool) {
    const {rows: [user]} = await pool.query<{id: string}>(
      "INSERT INTO users(email,name) VALUES('lanes-perf@example.test','Диспетчер перевозок') RETURNING id",
    );
    const {rows: [project]} = await pool.query<{id: string}>(
      "INSERT INTO projects(key,name,lead_id) VALUES('TRANS','Планирование перевозок',$1) RETURNING id", [user!.id],
    );
    await disablePerfAutoAnalyze(pool, statsTables);
    for (let first = 1; first <= 200_000; first += 10_000) {
      await pool.query(
        `INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id,labels)
         SELECT $1,n,'Уточнить расписание на маршруте № ' || n,t.id,
           CASE WHEN n%7=0 THEN d.id ELSE s.id END,p.id,$2,
           CASE WHEN n%6=0 THEN ARRAY['межгород','срочно'] WHEN n%2=0 THEN ARRAY['межгород']
                WHEN n%3=0 THEN ARRAY['срочно'] ELSE '{}'::text[] END
         FROM issue_types t JOIN issue_statuses s ON s.project_id=t.project_id AND s.is_default
         JOIN issue_statuses d ON d.project_id=t.project_id AND d.category='done'
         CROSS JOIN issue_priorities p CROSS JOIN generate_series($3::int,$4::int) n
         WHERE t.project_id=$1 AND t.is_default AND p.is_default`,
        [project!.id, user!.id, first, first + 9_999],
      );
    }
  },
};

function p95(times: number[]) {
  return times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1]!;
}

for (const mode of perfStatsModes()) test('query swimlanes and TQL card colors on 200,000 issues, ' + mode, async t => {
  for (let iteration = 1; iteration <= 3; iteration++) await t.test('run ' + iteration, async t => {
    const fixture = await issueFixture(t, undefined, dataset);
    const {rows: [project]} = await fixture.db.pool.query<{id: string}>("SELECT id FROM projects WHERE key='TRANS'");
    await fixture.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')", [project!.id, fixture.admin.id]);
    const request = (path: string, method = 'GET', body?: unknown) => fixture.request(fixture.admin, path, method, body);
    const board = await response<Board>(await request('/projects/' + project!.id + '/boards', 'POST', {
      name: 'Поставка между городами', kind: 'kanban',
    }), 201);
    const path = '/boards/' + board.id;
    const configured = await response<Board>(await request(path, 'PATCH', {
      name: board.name, version: board.version, columns: board.columns, swimlanes: 'query',
      presentation: {
        lanes: [{name: 'Межгород', q: 'labels = "межгород"'}, {name: 'Приоритетная доставка', q: 'labels = "срочно"'}],
        colors: {mode: 'query', rules: [
          {q: 'labels = "срочно"', color: '#bb3311'}, {q: 'labels = "межгород"', color: '#1155aa'},
        ]},
      },
    }), 200);
    await analyzePerfTables(fixture.db.pool, mode, statsTables);

    const column = configured.columns.find(({statusIds}) => statusIds.includes(configured.statuses.find(({isDefault}) => isDefault)!.id))!;
    const cards = path + '/cards?limit=50&columnId=' + column.id;
    const lanesTimes: number[] = [], listTimes: number[] = [], laneTimes: number[] = [], cardTimes: number[] = [], overviewTimes: number[] = [];
    const measure = async <T>(url: string, times: number[], warmup: boolean) => {
      const start = performance.now();
      const value = await response<T>(await request(url), 200);
      if (!warmup) times.push(performance.now() - start);
      return value;
    };
    for (let sample = 0; sample < 25; sample++) {
      const warmup = sample < 5;
      const lanes = await measure<Page<BoardLane>>(path + '/lanes', lanesTimes, warmup);
      assert.deepEqual(lanes.items.map(({id}) => id), ['query:0', 'query:1', 'other']);
      const list = await measure<Page<BoardIssue>>(cards, listTimes, warmup);
      assert.equal(list.items.length, 50);
      assert.ok(list.items.some(card => card.laneId === 'query:0' && card.color === '#bb3311'));
      const lane = await measure<Page<BoardIssue>>(cards + '&laneId=query:1', laneTimes, warmup);
      assert.equal(lane.items.length, 50);
      assert.ok(lane.items.every(card => card.laneId === 'query:1' && card.color === '#bb3311' && !card.labels.includes('межгород')));
      const detail = await measure<{items: BoardIssue[]}>(path + '/cards/' + lane.items[0]!.id, cardTimes, warmup);
      assert.equal(detail.items[0]?.color, '#bb3311');
      const overview = await measure<BoardOverview>(path + '/overview', overviewTimes, warmup);
      assert.equal(overview.columns.reduce((total, entry) => total + entry.count, 0), 200_000);
    }
    t.diagnostic(`p95 ms: lanes=${p95(lanesTimes).toFixed(1)}, list=${p95(listTimes).toFixed(1)}, lane cards=${p95(laneTimes).toFixed(1)}, changed card=${p95(cardTimes).toFixed(1)}, overview=${p95(overviewTimes).toFixed(1)}`);
    for (const [name, times] of [['lanes', lanesTimes], ['list', listTimes], ['lane cards', laneTimes], ['overview', overviewTimes]] as const)
      assert.ok(p95(times) < 300, name + ' must stay below 300 ms p95');
    assert.ok(p95(cardTimes) < 100, 'changed card must stay below 100 ms p95');
  });
});
