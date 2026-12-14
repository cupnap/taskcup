import assert from 'node:assert/strict';
import {test} from 'node:test';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {issueFixture, response} from './issues-fixture';
import {perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const issueCount = 200_000;
const epicCount = 64;
const storyCount = 64_000;
const subtaskCount = 3_200;
const descendants = epicCount + storyCount + subtaskCount;
const tables = ['issues','query_document_issue_rows','projects','issue_types','issue_counters','permission_rules','users','project_members'];
const dataset: TestDataset = {
  name:'portfolio200k',
  sources:[__filename,...perfSources],
  async build(pool) {
    await disablePerfAutoAnalyze(pool,tables);
    const project = await seedPerfIssues(pool,'PLAN',0,{analyze:false});
    await pool.query("INSERT INTO issue_hierarchy_levels(level,name) VALUES(2,'Initiative')");
    await pool.query(`UPDATE issue_type_catalogue c SET hierarchy_override=2 FROM issue_types t
      WHERE t.project_id=$1 AND t.name='История' AND c.id=t.catalogue_id`,[project.id]);

    const client = await pool.connect();
    const issueIds = new Map<number,string>();
    async function insert(type: string, first: number, last: number, parentNumber?: (n: number) => number, keepIds = false) {
      for (let start=first;start<=last;start+=5_000) {
        const numbers = Array.from({length:Math.min(5_000,last-start+1)},(_,index) => start+index);
        const parents = numbers.map(number => parentNumber ? issueIds.get(parentNumber(number))! : null);
        const {rows} = await client.query<{id:string;number:number}>(
          `INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,description,author_id,parent_id)
           SELECT p.id,n,t.id,s.id,r.id,'Сверить график перевозок · ' || n,
             CASE WHEN n%4<>0 THEN repeat('Сверить накладную и номер маршрута. ',3+n%8) ELSE '' END,p.lead_id,parent_id
           FROM unnest($2::int[],$3::uuid[]) child(n,parent_id)
           JOIN projects p ON p.id=$1 JOIN issue_types t ON t.project_id=p.id AND ${type}
           JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
           JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default
           RETURNING id,number`,[project.id,numbers,parents],
        );
        assert.equal(rows.length,numbers.length);
        if (keepIds) for (const {id,number} of rows) issueIds.set(number,id);
      }
    }
    const storyStart = epicCount+2;
    const subtaskStart = storyStart+storyCount;
    try {
      // Every seeded issue has no sprint and inherits none. Skip the empty
      // sprint-history lookup only while inserting the fixture.
      await client.query('ALTER TABLE issues DISABLE TRIGGER record_board_sprint_membership');
      // A cached sequential foreign-key check against a growing table would
      // dominate preparation. Leave the benchmark connections at defaults.
      await client.query('SET enable_seqscan=off');
      await insert('t.hierarchy_level=2',1,1,undefined,true);
      await insert('t.epic',2,epicCount+1,() => 1,true);
      await insert('t.is_default',storyStart,subtaskStart-1,number => 2+(number-2)%epicCount,true);
      await insert('t.subtask',subtaskStart,descendants+1,number => storyStart+20*(number-subtaskStart));
      await insert('t.is_default',descendants+2,issueCount);
    } finally {
      try {
        await client.query('ALTER TABLE issues ENABLE TRIGGER record_board_sprint_membership');
        await client.query('RESET enable_seqscan');
      } finally { client.release(); }
    }
    await pool.query('UPDATE issue_counters SET last_number=$2 WHERE project_id=$1',[project.id,issueCount]);
  },
};

for (const mode of perfStatsModes()) {
  test('Plans descendants return a wide sorted branch on 200k issues (' + mode + ')',{timeout:900_000},async t => {
    const f = await issueFixture(t,undefined,dataset);
    await f.db.pool.query(
      "INSERT INTO project_members(project_id,user_id,role) SELECT id,$1,'viewer' FROM projects WHERE key='PLAN'",[f.viewer.id]);
    await analyzePerfTables(f.db.pool,mode,tables);
    for (const [label,operator,expected] of [
      ['descendants','IN',descendants],['negated descendants','NOT IN',issueCount-descendants],
    ] as const) {
      await t.test(label,async () => {
        const q = 'project = PLAN AND issue ' + operator + ' descendantsOf("PLAN-1") ORDER BY rank DESC';
        const params = new URLSearchParams({q,limit:'50'});
        const sample = async () => {
          const start = performance.now();
          const result = await response<{count:number;items:unknown[];nextCursor:string}>(
            await f.request(f.viewer,'/query/search?' + params),200);
          const duration = performance.now()-start;
          assert.equal(result.count,expected);
          assert.equal(result.items.length,50);
          assert.ok(result.nextCursor);
          return duration;
        };
        for (let index=0;index<3;index++) await sample();
        for (let run=1;run<=3;run++) {
          const timings: number[] = [];
          for (let index=0;index<20;index++) timings.push(await sample());
          const p95 = timings.sort((a,b) => a-b)[Math.ceil(timings.length*0.95)-1]!;
          t.diagnostic(mode + ' run ' + run + ' ' + label + ' HTTP p95 ' + p95.toFixed(1) + ' ms (' + timings.length + ')');
          assert.ok(p95<300,label + ' p95 ' + p95.toFixed(1) + ' ms exceeds 300 ms');
        }
      });
    }
  });
}
