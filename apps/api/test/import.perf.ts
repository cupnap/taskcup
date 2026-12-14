import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Client} from 'pg';
import {setTimeout as delay} from 'node:timers/promises';
import {importJobSchema, type ImportJob, type ImportJobInput, type ImportMapping, type Issue} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';
import {perfIssues, perfProject} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const volume = 50_000;
const key = 'IMPRF';
const tables = ['issues','issue_history','issue_comments','issue_components','import_job_rows','import_issue_sources','import_jobs'];
const data = perfIssues(key,200_000);
const mapping: ImportMapping = {version:1,delimiter:';',columns:[
  {index:0,header:'Идентификатор',field:'sourceId'},
  {index:1,header:'Заголовок',field:'title'},
  {index:2,header:'Описание',field:'description'},
  {index:3,header:'Категория',field:'labels'},
  {index:4,header:'Срок',field:'dueDate'},
  {index:5,header:'Исполнитель',field:'assignee'},
  {index:6,header:'Компонент',field:'components'},
  {index:7,header:'Родитель',field:'parent'},
  {index:8,header:'Комментарий',field:'comments'},
]};
const subjects = ['Пересчитать остатки','Перенести окно доставки','Уточнить стоимость тарифа',
  'Согласовать возврат','Проверить накладную','Внести адрес в реестр'];
const labels = ['склад','сверка','доставка','партнёры','возврат','документы'];
const components = ['Склад','Распределение','Документы'];
const p95 = (values: number[]) => values.slice().sort((a,b) => a-b)[Math.ceil(values.length*0.95)-1]!;
const terminal = new Set<ImportJob['state']>(['ready','completed','failed','cancelled']);

function rows(count: number, assignee?: string) {
  return Array.from({length:count},(_,index) => {
    const number = index + 1;
    return {
      sourceId:'товар-'+(41_371+number),
      title:subjects[index%subjects.length]!+' · заказ '+(4875+7919*number),
      description:index%17 === 0 ? '' : index%29 === 0
        ? 'Требуется сверить квитанции.\nКлиент написал: "Укажите точное время"; склад ждёт подтверждения. '.repeat(10)
        : 'Получатель: '+(index%2 ? 'Петров' : 'Кузнецова')+'. Маршрут № '+(number%293)+', окно '+(index%8+9)+':00.',
      labels:index%11 === 0 ? [] : [labels[Math.floor(index/23)%labels.length]!],
      dueDate:index%7 === 0 ? undefined : '2027-02-'+String(1+number%28).padStart(2,'0'),
      assignee:number%3 === 0 ? assignee : undefined,
      component:assignee && number%5 === 0 ? components[Math.floor(number/5)%components.length] : undefined,
      parent:assignee && number%10 === 0 ? 'товар-'+(41_370+number) : undefined,
      comment:assignee && number%7 === 0 ? 'Клиент просил перезвонить после 15:00 · рейс '+number : undefined,
    };
  });
}

function csv(issues: ReturnType<typeof rows>) {
  const quote = (value = '') => '"' + value.replace(/"/g,'""') + '"';
  return mapping.columns.map(column => column.header).join(';')+'\r\n' + issues.map(issue =>
    [issue.sourceId,issue.title,issue.description,issue.labels[0],issue.dueDate,
      issue.assignee,issue.component,issue.parent,issue.comment].map(quote).join(';')).join('\r\n');
}

async function fixture(t: Parameters<typeof issueFixture>[0], mode: 'stale'|'fresh') {
  const f = await issueFixture(t,undefined,data);
  const project = await perfProject(f.db.pool,key);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin'),($1,$3,'member')",
    [project.id,f.admin.id,f.member.id]);
  await disablePerfAutoAnalyze(f.db.pool,tables);
  await analyzePerfTables(f.db.pool,mode,tables);
  const path = '/projects/'+project.id;
  const status = async (id: string, projectPath = path) => importJobSchema.parse(await response(
    await f.request(f.member,projectPath+'/imports/jobs/'+id),200));
  const submit = async (content: string, options: ImportJobInput, projectPath = path) => {
    const body = new FormData();
    body.append('config',JSON.stringify(options));
    body.append('file',new Blob([content],{type:options.format === 'csv' ? 'text/csv' : 'application/json'}),'поставки.'+options.format);
    const result = await fetch(f.base+projectPath+'/imports/jobs',{
      method:'POST',headers:{cookie:f.member.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'},body,
    });
    return importJobSchema.parse(await response(result,202));
  };
  const wait = async (id: string, predicate: (job: ImportJob)=>boolean, timeout = 45_000, projectPath = path) => {
    const deadline = Date.now()+timeout;
    let job: ImportJob;
    do {
      job = await status(id,projectPath);
      if (predicate(job)) return job;
      assert.ok(!terminal.has(job.state),JSON.stringify(job).slice(0,400));
      await delay(200);
    } while (Date.now() < deadline);
    assert.fail('Import status deadline: '+JSON.stringify(job).slice(0,400));
  };
  return {...f,path,projectId:project.id,status,submit,wait};
}

for (const mode of perfStatsModes()) for (let run = 1; run <= 3; run++) {
  test(`eight concurrent CSV/JSON validations preserve another user's writes (${mode} run ${run})`, {timeout:180_000}, async t => {
    const f = await fixture(t,mode);
    const issues = rows(12_000);
    const csvFile = csv(issues);
    const jsonFile = JSON.stringify({issues});
    let stopped = false;
    let completed = 0;
    const previews = Array.from({length:8},async (_,index) => {
      const json = index%2 === 1;
      do {
        const accepted = await f.submit(json ? jsonFile : csvFile,
          json ? {format:'json',mode:'preview'} : {format:'csv',mode:'preview',mapping});
        const job = await f.wait(accepted.id, ({state}) => state === 'ready');
        assert.equal(job.report?.valid,issues.length,JSON.stringify(job.report?.problems.slice(0,3)));
        completed++;
      } while (!stopped);
    });
    const writes = async () => {
      const latencies: number[] = [];
      try {
        for (let index = 0; index < 60; index++) {
          const title = 'Изменить маршрут экспедиции № '+(index+735);
          const start = performance.now();
          const created = await response<Issue>(await f.request(f.admin,f.path+'/issues','POST',{title}),201);
          latencies.push(performance.now()-start);
          assert.equal(created.title,title);
        }
      } finally {
        stopped = true;
      }
      return latencies;
    };
    const [latencies] = await Promise.all([writes(),Promise.all(previews)]).finally(async () => {
      stopped = true;
      await Promise.allSettled(previews);
    });
    const writeP95 = p95(latencies);
    t.diagnostic(`${mode} run ${run}: 8 CSV/JSON validation clients × ${issues.length} rows, ${completed} completed previews, 60 concurrent creates p95 ${writeP95.toFixed(1)} ms`);
    assert.ok(completed >= 8);
    assert.ok(writeP95 <= 300,'Create p95 exceeded 300 ms under validation load');
  });

  test(`50,000 heterogeneous rows preserve edit latency in every import quarter (${mode} run ${run})`, {timeout:300_000}, async t => {
    const f = await fixture(t,mode);
    await f.db.pool.query('UPDATE projects SET lead_id=$2,component_default_to_lead=true WHERE id=$1',[f.projectId,f.admin.id]);
    await f.db.pool.query('INSERT INTO project_components(project_id,name) SELECT $1,name FROM unnest($2::text[]) source(name)',
      [f.projectId,components]);
    const assignee = (await f.db.pool.query<{email:string}>('SELECT email FROM users WHERE id=$1',[f.member.id])).rows[0]!.email;
    const secondary = await f.project('IMPSM',f.member);
    const secondaryPath = '/projects/'+secondary.id;
    const content = csv(rows(volume,assignee));
    const start = performance.now();
    const deadline = start+180_000;
    const accepted = await f.submit(content,{format:'csv',mode:'import',mapping});
    const quarterLatencies:number[][] = [[],[],[],[]];
    let progress = accepted;
    let finishedAt = 0;
    const stop = new AbortController();
    const watch = async () => {
      while (performance.now() < deadline) {
        stop.signal.throwIfAborted();
        progress = await f.status(accepted.id);
        if (progress.state === 'completed') {
          finishedAt = performance.now();
          return progress;
        }
        assert.ok(!terminal.has(progress.state),JSON.stringify(progress).slice(0,400));
        await delay(progress.state==='importing' ? 500 : 100,undefined,{signal:stop.signal});
      }
      assert.fail('Import did not complete within 180 seconds: '+JSON.stringify(progress).slice(0,400));
    };
    const edit = async () => {
      while (progress.state!=='importing' && progress.state!=='completed' && !stop.signal.aborted)
        await delay(40,undefined,{signal:stop.signal});
      for (let index=0; progress.state!=='completed' && !stop.signal.aborted; index++) {
        const {state,processed} = progress;
        const title = 'Согласовать новую отгрузку · '+index;
        const number = 1+(index*7919)%200_000;
        const before = performance.now();
        const edited = await response<Issue>(await f.request(f.admin,'/issues/'+key+'-'+number,'PATCH',{title}),200);
        const elapsed = performance.now()-before;
        if (state==='importing' && processed<volume) quarterLatencies[Math.floor(processed*4/volume)]!.push(elapsed);
        assert.equal(edited.title,title);
        if (!stop.signal.aborted) await delay(150,undefined,{signal:stop.signal});
      }
    };
    const checkFairness = async () => {
      await f.wait(accepted.id,({state,processed}) => state==='importing' && processed>0,deadline-performance.now());
      const smaller = await f.submit(csv(rows(300)),{format:'csv',mode:'import',mapping},secondaryPath);
      const completed = await f.wait(smaller.id,({state}) => state==='completed',deadline-performance.now(),secondaryPath);
      assert.equal(completed.created,300,JSON.stringify(completed.report?.problems.slice(0,3)));
      assert.equal((await f.status(accepted.id)).state,'importing','The second project must get dispatch turns while the first project imports');
      return smaller;
    };
    const work = [watch(),checkFairness(),edit()] as const;
    const [result,smaller] = await Promise.all(work).finally(async () => {
      stop.abort();
      await Promise.allSettled(work);
    });
    const elapsed = finishedAt-start;
    const latencies = quarterLatencies.flat();
    const editP95 = p95(latencies);
    const quarterP95 = quarterLatencies.map(latencies => p95(latencies));
    const quarters = quarterP95.map((latency,index) =>
      `${latency?.toFixed(1) ?? '—'} ms (${quarterLatencies[index]!.length})`,
    );
    t.diagnostic(`${mode} run ${run}: ${latencies.length} edits p95 ${editP95?.toFixed(1) ?? '—'} ms; quarters ${quarters.join(' / ')}`);
    t.diagnostic(`${mode} run ${run}: 50,000-row import completed in ${(elapsed/1000).toFixed(1)} s`);
    assert.ok(elapsed <= 180_000,'Import exceeded 180 seconds');
    assert.equal(result.processed,volume);
    assert.equal(result.created,volume,JSON.stringify(result.report?.problems.slice(0,3)));
    assert.equal(result.skipped,0);
    // The timed requests use the product pool. Verify the completed dataset
    // through a separate session with the database's maintenance timeout.
    const verification = new Client({connectionString:f.db.pool.options.connectionString});
    try {
      await verification.connect();
      const {rows:[materialized]} = await verification.query<{issues:number}>(
        'SELECT count(*)::int AS issues FROM issues WHERE project_id=$1',[f.projectId],
      );
      assert.equal(materialized?.issues,200_000+volume);
      const {rows:[effects]} = await verification.query<{explicit:number;automatic:number;components:number;parents:number;comments:number}>(
        `SELECT count(*) FILTER (WHERE i.assignee_id=$2)::int AS explicit,
                count(*) FILTER (WHERE i.assignee_id=$3)::int AS automatic,
                count(*) FILTER (WHERE i.parent_id IS NOT NULL)::int AS parents,
                count(*) FILTER (WHERE ic.component_id IS NOT NULL)::int AS components,
                count(*) FILTER (WHERE c.id IS NOT NULL)::int AS comments
         FROM import_job_matches m JOIN issues i ON i.id=m.issue_id
         LEFT JOIN issue_components ic ON ic.issue_id=i.id
         LEFT JOIN issue_comments c ON c.issue_id=i.id
         WHERE m.job_id=$1 AND m.reference LIKE 'row:%'`,[accepted.id,f.member.id,f.admin.id],
      );
      assert.deepEqual(effects,{explicit:Math.floor(volume/3),automatic:volume-Math.floor(volume/3),
        components:Math.floor(volume/5),parents:Math.floor(volume/10),comments:Math.floor(volume/7)});
      const {rows:[related]} = await verification.query<{parent:string;component:string;comment:string;watching:boolean}>(
        `SELECT p.title AS parent,component.name AS component,c.body AS comment,
                EXISTS (SELECT 1 FROM issue_watchers w WHERE w.issue_id=i.id AND w.user_id=$2) AS watching
         FROM import_job_matches m JOIN issues i ON i.id=m.issue_id JOIN issues p ON p.id=i.parent_id
         JOIN issue_components ic ON ic.issue_id=i.id JOIN project_components component ON component.id=ic.component_id
         JOIN issue_comments c ON c.issue_id=i.id WHERE m.job_id=$1 AND m.reference='source:товар-41581'`,
        [accepted.id,f.member.id],
      );
      assert.deepEqual(related,{parent:subjects[208%subjects.length]+' · заказ '+(4875+7919*209),component:'Склад',
        comment:'Клиент просил перезвонить после 15:00 · рейс 210',watching:true});
      const {rows:events} = await verification.query<{id:string;count:number}>(
        `SELECT payload->>'jobId' AS id, count(*)::int AS count
         FROM outbox_events WHERE type='import.completed' AND payload->>'jobId'=ANY($1::text[]) GROUP BY 1`,
        [[accepted.id,smaller.id]],
      );
      assert.deepEqual(new Map(events.map(event => [event.id,event.count])),new Map([[accepted.id,1],[smaller.id,1]]));
    } finally {
      await verification.end();
    }
    for (const [index,latencies] of quarterLatencies.entries()) {
      assert.ok(latencies.length>=20,`Import quarter ${index+1} must contain at least 20 sampled edits`);
      assert.ok(quarterP95[index]!<=300,`Edit p95 ${quarterP95[index]!.toFixed(1)} ms exceeded 300 ms in import quarter ${index+1}`);
    }
  });
}
