import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {test} from 'node:test';
import {importJobSchema,type ImportJob} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';
import {captureStatements} from './import-plan-capture';

async function write(f:Awaited<ReturnType<typeof issueFixture>>,document:unknown) {
  const route = `/projects/${f.main.id}/imports/jobs`;
  const form = new FormData();
  form.set('file',new Blob([JSON.stringify(document)]),'выгрузка.json');
  form.set('config',JSON.stringify({format:'json',mode:'import'}));
  const job = importJobSchema.parse(await response(await fetch(f.base+route,{method:'POST',
    headers:{cookie:f.member.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'},body:form}),202));
  for (const until=Date.now()+800_000;Date.now()<until;) {
    const {rows:[row]} = await f.db.pool.query<Pick<ImportJob,'state'|'created'|'updated'|'report'>>(
      'SELECT state,created,updated,report FROM import_jobs WHERE id=$1',[job.id]);
    if (row && ['completed','failed'].includes(row.state)) return row;
    await sleep(500);
  }
  assert.fail('The import did not settle');
}

const issueInserts = (statements:readonly {text:string}[]) =>
  statements.filter(({text}) => /INSERT INTO issues\(id,project_id,number/.test(text)).length;

for (const [interval,first,maximum] of [[40,0,96],[100,50,57]] as const) {
  test(`Import batches 1920 work items with a worklog every ${interval} rows`,{timeout:900_000},async t => {
    const f = await issueFixture(t);
    const n = 1920;
    const document = {issues:Array.from({length:n},(_,index) => ({sourceId:'s-'+index,title:'Сверить накладную № '+(4875+index),
      description:index%3 ? 'Маршрут '+index%293 : '',labels:[index%2 ? 'склад' : 'доставка'],...(index%interval===first && {worklogs:[{seconds:3600,startedAt:'2025-06-20T08:00:00Z',comment:'Сверка'}]})}))};
    const written = await captureStatements(() => write(f,document));
    const inserts = issueInserts(written.statements);
    t.diagnostic(`${inserts} issue INSERTs, ${written.statements.length} statements`);
    assert.equal(written.value.state,'completed');
    assert.equal(written.value.created,n);
    assert.equal(written.value.report?.problemCount,0);
    const {rows:[worklogs]} = await f.db.pool.query<{count:number}>(
      'SELECT count(*)::int AS count FROM worklog_entries WHERE comment=$1 AND seconds=3600',['Сверка']);
    assert.equal(worklogs?.count,Math.ceil((n-first)/interval));
    assert.ok(inserts <= maximum,`${inserts} issue INSERTs for ${n} rows with a worklog every ${interval}, expected at most ${maximum}`);
  });
}

test('A named re-export batches new work items on either side of an existing source', {timeout:300_000},async t => {
  const f = await issueFixture(t);
  const source = {id:'logistics-estimates'};
  const issues = Array.from({length:130},(_,index) => ({sourceId:'warehouse-'+index,title:'Накладная № '+(4875+index)}));
  const previous = await write(f,{source,issues:[{...issues[45],title:'Черновик накладной'}]});
  assert.equal(previous.created,1);
  const written = await captureStatements(() => write(f,{source,issues}));
  assert.deepEqual([written.value.state,written.value.created,written.value.updated,written.value.report?.problemCount],
    ['completed',129,1,0]);
  assert.equal(issueInserts(written.statements),2);
});
