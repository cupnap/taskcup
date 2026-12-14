import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {test} from 'node:test';
import {importJobSchema,type ImportJob} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';
import {captureStatements,type Statement} from './import-plan-capture';
import {captureImportWorker} from './import-worker-capture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
type Settled = Pick<ImportJob,'state'|'created'|'report'> & {error_code:string|null};

const declines = (statements:readonly Statement[]) =>
  statements.filter(({text}) => /^\s*ROLLBACK TO SAVEPOINT issue_transfer_attempt/.test(text)).length;

const invoices = (n:number) => ({issues:Array.from({length:n},(_,index) => ({sourceId:'s-'+index,
  title:'Сверить накладную № '+(4875+index),description:index%3 ? 'Маршрут '+index%293 : '',labels:[index%2 ? 'склад' : 'доставка']}))});

// Waits for the import, but stops as soon as the declined batch attempts pass the limit.
async function importWithin(f:Fixture,document:unknown,limit:number,statements:readonly Statement[]) {
  const form = new FormData();
  form.set('file',new Blob([JSON.stringify(document)]),'накладные.json');
  form.set('config',JSON.stringify({format:'json',mode:'import'}));
  const job = importJobSchema.parse(await response(await fetch(f.base+`/projects/${f.main.id}/imports/jobs`,{method:'POST',
    headers:{cookie:f.member.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'},body:form}),202));
  for (const until = Date.now()+600_000; Date.now()<until;) {
    const {rows:[row]} = await f.db.pool.query<Settled>('SELECT state,created,report,error_code FROM import_jobs WHERE id=$1',[job.id]);
    if (row && ['completed','failed'].includes(row.state)) return row;
    assert.ok(declines(statements) <= limit,`${declines(statements)} declined batch attempts after ${row?.created} rows, expected at most ${limit}`);
    await sleep(250);
  }
  assert.fail('The import did not settle');
}

test('A project whose new work items take a default security level declines one batch per stretch of rows, not one per row',
  {timeout:900_000},async t => {
    const f = await issueFixture(t);
    const n = 960;
    await f.db.pool.query(`INSERT INTO permission_levels(project_id,name,principals,is_default)
      VALUES($1,'Внутренний',ARRAY['role:member','role:admin'],true)`,[f.main.id]);
    const limit = Math.ceil(n/96)+1;
    const written = await captureStatements(statements => importWithin(f,invoices(n),limit,statements));
    t.diagnostic(`${declines(written.statements)} declined batch attempts, ${written.statements.length} statements`);
    assert.deepEqual([written.value.state,written.value.error_code,written.value.created,written.value.report?.problemCount],
      ['completed',null,n,0]);
    const {rows:[levels]} = await f.db.pool.query<{count:number}>(
      'SELECT count(*)::int AS count FROM issues WHERE project_id=$1 AND security_level_id IS NOT NULL',[f.main.id]);
    assert.equal(levels?.count,n);
    assert.ok(declines(written.statements) <= limit);
  });

test('A database that times out every multi-row insert costs a few batch attempts per stretch, and every row is still written',
  {timeout:900_000},async t => {
    const f = await issueFixture(t);
    const n = 300;
    await f.db.pool.query(`CREATE FUNCTION slow_import_batch() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF (SELECT count(*) FROM fresh) > 1 THEN PERFORM pg_sleep(2); END IF; RETURN NULL; END $$`);
    await f.db.pool.query(`CREATE TRIGGER slow_import_batch AFTER INSERT ON issues REFERENCING NEW TABLE AS fresh
      FOR EACH STATEMENT EXECUTE FUNCTION slow_import_batch()`);
    // The full width is retried once, then the job steps down to single rows.
    const limit = 3*Math.ceil(n/96)+2;
    const written = await captureStatements(statements => importWithin(f,invoices(n),limit,statements));
    t.diagnostic(`${declines(written.statements)} declined batch attempts, ${written.statements.length} statements`);
    assert.deepEqual([written.value.state,written.value.error_code,written.value.created,written.value.report?.problemCount],
      ['completed',null,n,0]);
    const {rows:[titles]} = await f.db.pool.query<{count:number}>(
      "SELECT count(DISTINCT title)::int AS count FROM issues WHERE project_id=$1 AND title LIKE 'Сверить накладную%'",[f.main.id]);
    assert.equal(titles?.count,n);
    assert.ok(declines(written.statements) <= limit);
  });

test('A timeout for wide inserts leaves the rest of the import in smaller batches',{timeout:300_000},async t => {
  const f = await issueFixture(t);
  const n = 300;
  await f.db.pool.query(`CREATE FUNCTION limit_import_batch_width() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF (SELECT count(*) FROM fresh) > 64 THEN PERFORM pg_sleep(2); END IF; RETURN NULL; END $$`);
  await f.db.pool.query(`CREATE TRIGGER limit_import_batch_width AFTER INSERT ON issues REFERENCING NEW TABLE AS fresh
    FOR EACH STATEMENT EXECUTE FUNCTION limit_import_batch_width()`);
  const written = await captureStatements(statements => importWithin(f,invoices(n),14,statements));
  const inserts = written.statements.filter(({text}) => /INSERT INTO issues\(id,project_id,number/.test(text)).length;
  t.diagnostic(`${declines(written.statements)} savepoint rollbacks, ${inserts} issue inserts`);
  assert.deepEqual([written.value.state,written.value.created,written.value.report?.problemCount],['completed',n,0]);
  assert.equal(declines(written.statements),3,'The first timeout rolls back two savepoints and the confirming timeout rolls back one');
  assert.ok(inserts <= 7,`${inserts} issue inserts for ${n} rows, including two failed attempts at full width`);
});

const savepoints = (statements:readonly Statement[]) =>
  statements.filter(({text}) => /^\s*SAVEPOINT issue_transfer_attempt/.test(text)).length;
const sourceLookups = (statements:readonly Statement[]) =>
  statements.filter(({text}) => /SELECT source,issue_id FROM import_issue_sources WHERE project_id=\$1 AND source=ANY/.test(text)).length;
const namedExport = (n:number,title:string) => ({source:{id:'erp-склад'},issues:Array.from({length:n},(_,index) => ({
  sourceId:'r-'+index,title:title+' № '+(4875+index),description:'Получатель: Петров. Маршрут '+(index%293)+'.',
  labels:[index%2 ? 'склад' : 'доставка']}))});

async function submitAs(f:Fixture,user:Fixture['member'],document:unknown) {
  const form = new FormData();
  form.set('file',new Blob([JSON.stringify(document)]),'накладные.json');
  form.set('config',JSON.stringify({format:'json',mode:'import'}));
  return importJobSchema.parse(await response(await fetch(f.base+`/projects/${f.main.id}/imports/jobs`,{method:'POST',
    headers:{cookie:user.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'},body:form}),202));
}

type Progress = Settled & {updated:number;skipped:number;next_item:number};
async function importProgress(f:Fixture,id:string,accept:(row:Progress)=>boolean) {
  for (const until = Date.now()+600_000; Date.now()<until;) {
    const {rows:[row]} = await f.db.pool.query<Progress>(
      'SELECT state,created,updated,skipped,report,error_code,next_item FROM import_jobs WHERE id=$1',[id]);
    if (row && (accept(row) || ['completed','failed'].includes(row.state))) return row;
    await sleep(250);
  }
  assert.fail('The import did not settle');
}

async function importAs(f:Fixture,user:Fixture['member'],document:unknown) {
  const {id} = await submitAs(f,user,document);
  return importProgress(f,id,() => false);
}

for (const mode of ['transient','limit-48'] as const) test(`Batch width ${mode}`,{timeout:300_000},async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('CREATE TABLE import_insert_widths(ordinal bigserial,width int NOT NULL)');
  await f.db.pool.query('CREATE SEQUENCE import_batch_timeouts');
  const timeout = mode === 'transient' ? 'width > 64 AND NOT (SELECT is_called FROM import_batch_timeouts)' : 'width > 48';
  await f.db.pool.query(`CREATE FUNCTION check_import_batch_width() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE width int=(SELECT count(*) FROM fresh);
    BEGIN
      IF ${timeout} THEN
        PERFORM nextval('import_batch_timeouts');
        RAISE EXCEPTION 'injected statement timeout at width %',width USING ERRCODE='57014';
      END IF;
      INSERT INTO import_insert_widths(width) VALUES(width);
      RETURN NULL;
    END $$`);
  await f.db.pool.query(`CREATE TRIGGER check_import_batch_width AFTER INSERT ON issues REFERENCING NEW TABLE AS fresh
    FOR EACH STATEMENT EXECUTE FUNCTION check_import_batch_width()`);
  const job = await importAs(f,f.member,namedExport(384,'Накладная'));
  const {rows:[result]} = await f.db.pool.query<{widths:number[]|null;timeouts:number}>(`SELECT array_agg(width ORDER BY ordinal) AS widths,
    (SELECT CASE WHEN is_called THEN last_value::int ELSE 0 END FROM import_batch_timeouts) AS timeouts FROM import_insert_widths`);
  const batches = {count:result?.widths?.length,widths:[...new Set(result?.widths ?? [])]};
  t.diagnostic(JSON.stringify({...batches,timeouts:result?.timeouts,created:job.created}));
  assert.deepEqual([job.state,job.created,job.report?.problemCount],['completed',384,0]);
  const width = mode === 'transient' ? 96 : 48;
  assert.deepEqual(batches,{count:384/width,widths:[width]});
  assert.ok(result!.timeouts >= 1 && result!.timeouts <= (mode === 'transient' ? 1 : 3),`${result?.timeouts} timed-out inserts`);
});

test('960 named export revisions replay reads sources once per fresh window',{timeout:900_000},async t => {
  const f = await issueFixture(t);
  const document = namedExport(960,'Накладная');
  const first = await importAs(f,f.admin,document);
  assert.deepEqual([first.state,first.created],['completed',960]);
  const written = await captureImportWorker(() => importAs(f,f.member,document));
  const lookups = sourceLookups(written.statements);
  t.diagnostic(`${lookups} batch source lookups, ${written.statements.length} import statements, ${written.value.skipped} skipped`);
  const {state,created,updated,skipped,report} = written.value;
  assert.deepEqual([state,created,updated,skipped,report?.problemCount],['completed',0,0,960,0]);
  assert.equal(lookups,10,`${lookups} batch source lookups for 10 fresh windows`);
  assert.ok(written.statements.length <= 309,`${written.statements.length} import statements, expected at most 309`);
  assert.ok(!written.statements.some(({text}) => /^\s*(INSERT INTO issues\(id,project_id,number|UPDATE issues SET)/.test(text)));
});

async function hideAll(f:Fixture) {
  const {rows:[level]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Финансы',ARRAY['role:admin']) RETURNING id",[f.main.id]);
  await f.db.pool.query("UPDATE issues SET security_level_id=$1 WHERE project_id=$2 AND title LIKE 'Накладная №%'",[level!.id,f.main.id]);
}

// SQL ceilings for these documents are recorded on the previous release in an earlier run.
for (const [name,hidden,revised,mixed,expected,sqlLimit] of [
  ['a revised named export updates the visible earlier work items',false,true,false,{created:0,updated:960},44_329],
  ['a revised named export creates copies of hidden earlier work items',true,true,false,{created:960,updated:0},50_089],
  ['new rows alternate with revisions of earlier work items',false,true,true,{created:480,updated:480},46_249],
  ['the same named export meets hidden earlier work items',true,false,false,undefined,undefined],
] as const) test(`A re-import where ${name} prepares one batch per stretch`,{timeout:900_000},async t => {
  const f = await issueFixture(t);
  const n = 960;
  const earlier = namedExport(n,'Накладная');
  if (mixed) earlier.issues = earlier.issues.filter((_,index) => index%2 === 0);
  const first = await importAs(f,f.admin,earlier);
  assert.deepEqual([first.state,first.created],['completed',mixed ? n/2 : n]);
  if (hidden) await hideAll(f);
  const written = await captureImportWorker(() => importAs(f,f.member,namedExport(n,revised ? 'Уточнённая накладная' : 'Накладная')));
  t.diagnostic(`${sourceLookups(written.statements)} batch source lookups, ${savepoints(written.statements)} attempts, `+
    `${written.statements.length} statements`);
  t.diagnostic(JSON.stringify({created:written.value.created,updated:written.value.updated}));
  assert.deepEqual([written.value.state,written.value.report?.problemCount],['completed',0]);
  if (expected) assert.deepEqual([written.value.created,written.value.updated],[expected.created,expected.updated]);
  assert.ok(sourceLookups(written.statements) <= Math.ceil(n/96),`${sourceLookups(written.statements)} batch source lookups`);
  assert.ok(savepoints(written.statements) <= n+Math.ceil(n/96)+2,`${savepoints(written.statements)} attempts for ${n} single rows`);
  if (sqlLimit) assert.ok(written.statements.length <= sqlLimit,`${written.statements.length} import statements, expected at most ${sqlLimit}`);
});

async function holdCheckpoint(f:Fixture,ordinal:number) {
  await f.db.pool.query(`CREATE FUNCTION hold_import_checkpoint() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN NEW.ready_at='infinity'; RETURN NEW; END $$`);
  await f.db.pool.query(`CREATE TRIGGER hold_import_checkpoint BEFORE UPDATE OF next_item ON import_jobs
    FOR EACH ROW WHEN (OLD.next_item<${ordinal} AND NEW.next_item=${ordinal}) EXECUTE FUNCTION hold_import_checkpoint()`);
}

test('A mixed window stops at the current row when the importing member loses access',{timeout:900_000},async t => {
  const f = await issueFixture(t);
  const earlier = namedExport(960,'Накладная');
  earlier.issues = earlier.issues.filter((_,index) => index%2 === 0);
  assert.equal((await importAs(f,f.admin,earlier)).created,480);
  await holdCheckpoint(f,95);
  const written = await captureImportWorker(async () => {
    const {id} = await submitAs(f,f.member,namedExport(960,'Уточнённая накладная'));
    const paused = await importProgress(f,id,job => job.next_item === 95);
    assert.deepEqual([paused.state,paused.created,paused.updated],['running',47,48]);
    assert.equal((await f.request(f.admin,`/projects/${f.main.id}/members/${f.member.id}`,'DELETE')).status,204);
    await f.db.pool.query('UPDATE import_jobs SET ready_at=clock_timestamp() WHERE id=$1',[id]);
    const final = await importProgress(f,id,() => false);
    assert.equal((await f.request(f.member,`/projects/${f.main.id}/imports/jobs/${id}`)).status,404);
    return final;
  });
  t.diagnostic(`${sourceLookups(written.statements)} batch source lookups, ${written.statements.length} import statements`);
  assert.deepEqual([written.value.state,written.value.error_code,written.value.next_item,written.value.created,written.value.updated],
    ['failed','IMPORT_ACCESS_REVOKED',95,47,48]);
  assert.ok(sourceLookups(written.statements) <= 1,`${sourceLookups(written.statements)} batch source lookups before revocation`);
  assert.ok(written.statements.length <= 4_630,`${written.statements.length} import statements before revocation`);
});

test('An exact source match that becomes hidden in a prepared batch is imported as a private copy',
  {timeout:300_000},async t => {
    const f = await issueFixture(t);
    const named = namedExport(130,'Накладная');
    const document = {...named,issues:named.issues.map((row,index) => index ? row :
      {...row,worklogs:[{seconds:1800,startedAt:'2025-06-20T08:00:00Z',comment:'Сверка'}]})};
    assert.equal((await importAs(f,f.admin,document)).created,130);
    await holdCheckpoint(f,1);
    const {id} = await submitAs(f,f.member,document);
    const paused = await importProgress(f,id,job => job.next_item === 1);
    assert.equal(paused.state,'running');
    const {rows:[level]} = await f.db.pool.query<{id:string}>(
      "INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Финансы',ARRAY['role:admin']) RETURNING id",[f.main.id]);
    const title = document.issues[15]!.title;
    await f.db.pool.query('UPDATE issues SET security_level_id=$1 WHERE project_id=$2 AND title=$3',[level!.id,f.main.id,title]);
    await f.db.pool.query('UPDATE import_jobs SET ready_at=clock_timestamp() WHERE id=$1',[id]);
    const final = await importProgress(f,id,() => false);
    assert.deepEqual([final.state,final.created,final.updated,final.report?.problemCount],['completed',1,0,0]);
    const {rows} = await f.db.pool.query<{security_level_id:string|null}>(
      'SELECT security_level_id FROM issues WHERE project_id=$1 AND title=$2 ORDER BY number',[f.main.id,title]);
    assert.deepEqual(rows,[{security_level_id:level!.id},{security_level_id:null}]);
  });

test('A run of rows that need the single path is written without offering a batch before each of them',{timeout:900_000},async t => {
  const f = await issueFixture(t);
  const n = 960;
  const single = 480;
  const document = {issues:Array.from({length:n},(_,index) => ({sourceId:'s-'+index,title:'Сверить накладную № '+(4875+index),
    ...(index<single && {worklogs:[{seconds:1800,startedAt:'2025-06-20T08:00:00Z',comment:'Сверка'}]})}))};
  const written = await captureStatements(() => importAs(f,f.member,document));
  t.diagnostic(`${savepoints(written.statements)} attempts, ${written.statements.length} statements`);
  assert.deepEqual([written.value.state,written.value.created,written.value.report?.problemCount],['completed',n,0]);
  assert.ok(savepoints(written.statements) <= single+2*Math.ceil(n/96)+2,`${savepoints(written.statements)} attempts`);
});
