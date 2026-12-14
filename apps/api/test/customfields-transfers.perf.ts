import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {CustomFieldDefinition, CustomFieldTransfer} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';
import {perfIssues, perfProject} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const tables = ['issues', 'customfield_definitions', 'customfield_values', 'customfield_transfers', 'customfield_transfer_issues'];
const size = 200_000;

for (const mode of perfStatsModes()) {
  test('durable field transfer keeps same-project and unrelated issue writes responsive with ' + mode + ' statistics', async (t) => {
    const f = await issueFixture(t, undefined, perfIssues('XFER', size));
    const pool = f.db.pool;
    const project = await perfProject(pool, 'XFER');
    const unrelated = await f.project('YARD');
    await pool.query("INSERT INTO project_members VALUES($1,$2,'admin')", [project.id, f.admin.id]);
    await disablePerfAutoAnalyze(pool, tables);
    const fields = '/projects/' + project.id + '/custom-fields';

    for (let run = 1; run <= 3; run++) {
      const field = await response<CustomFieldDefinition>(await f.request(f.admin, fields, 'POST', {
        name:'Класс временной отгрузки ' + run, kind:'select', options:['Старая категория','Новая категория'],
      }), 201);
      const [source, target] = field.options;
      const {rowCount} = await pool.query(
        `INSERT INTO customfield_values(issue_id,field_id,value,text_value)
         SELECT id,$1,to_jsonb($2::text),$2 FROM issues WHERE project_id=$3 AND number<=$4`,
        [field.id, source!.id, project.id, size],
      );
      assert.equal(rowCount, size);
      await analyzePerfTables(pool, mode, tables);
      const started = performance.now();
      const job = await response<CustomFieldTransfer>(await f.request(f.admin, fields + '/' + field.id + '/transfers', 'POST',
        {operation:'delete-option', optionId:source!.id, targetId:target!.id}), 202);
      assert.equal(job.total, size);
      const same: number[] = [];
      const other: number[] = [];
      const deadline = started + 150_000;
      let state: string | undefined;
      while (performance.now() < deadline) {
        const {rows:[row]} = await pool.query<{state:string}>('SELECT state FROM customfield_transfers WHERE id=$1', [job.id]);
        state = row?.state;
        if (state === 'completed' || state === 'failed') break;
        const batch = Math.floor(Math.random() * size) + 1;
        const samples = [
          {values:same, path:'/issues/XFER-' + batch, method:'PATCH', status:200},
          {values:other, path:'/projects/' + unrelated.id + '/issues', method:'POST', status:201},
        ];
        for (const {values,path,method,status} of samples) {
          const start = performance.now();
          await response(await f.request(f.admin, path, method, {title:'Операция в ходе переноса ' + batch}), status);
          values.push(performance.now() - start);
        }
        await delay(45);
      }
      assert.equal(state, 'completed');
      const done = await response<CustomFieldTransfer>(await f.request(f.admin, fields + '/transfers/' + job.id), 200);
      assert.equal(done.processed, size);
      assert.equal((await pool.query('SELECT FROM customfield_values WHERE field_id=$1 AND text_value=$2 LIMIT 1', [field.id, source!.id])).rowCount, 0);
      for (const [scope,samples] of [['same project',same], ['unrelated project',other]] as const) {
        assert.ok(samples.length >= 20, 'measured at least 20 concurrent changes: ' + scope);
        const p95 = samples.sort((a,b) => a-b)[Math.ceil(samples.length * 0.95) - 1]!;
        console.log(mode, 'run', run, scope, 'p95', p95.toFixed(2), 'ms, transfer', (performance.now()-started).toFixed(0), 'ms');
        assert.ok(p95 < 300, scope + ' issue change p95 exceeds 300 ms');
      }
    }
  });
}
