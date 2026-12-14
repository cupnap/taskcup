import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool } from 'pg';
import { issueFixture, response } from './issues-fixture';
import { archiveLines, projectSeedPool, transferPath } from './site-project-transfer-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
type Value = {kind?:string; data?:{number:number;parentNumber:number|null;target?:number}; end?:boolean; records?:number; error?:{code:string;message:string}};

async function seed(f:Fixture,count:number) {
  const pool = projectSeedPool();
  try { return await seedRows(pool,f,count); }
  finally { await pool.end(); }
}

async function seedRows(pool:Pool,f:Fixture,count:number) {
  const {rows:[epic]} = await pool.query<{id:string}>(
    'SELECT id FROM issue_types WHERE project_id=$1 AND hierarchy_level=1',[f.main.id]);
  assert.ok(epic);
  for (let start=1;start<=count;start+=10000) {
    const end=Math.min(start+9999,count);
    await pool.query(`
    INSERT INTO issues(project_id,number,title,description,author_id,assignee_id,type_id,status_id,priority_id,labels)
    SELECT $1,n,(ARRAY['Сверить накладную','Запланировать отгрузку','Обновить журнал приёмки'])[1+n%3]||' № '||n,
      CASE WHEN n%4=0 THEN '' ELSE repeat('Сверить контейнеры с актом передачи. ',n%9+1) END,
      $2,CASE WHEN n%3<>0 THEN $3::uuid END,
      CASE WHEN n>$4::int/2 AND n<=$4::int-30 THEN $5::uuid ELSE t.id END,s.id,p.id,
      CASE WHEN n%5=0 THEN ARRAY['склад','доставка'] ELSE ARRAY[]::text[] END
    FROM generate_series($6::int,$7::int) n
    JOIN issue_types t ON t.project_id=$1 AND t.is_default
    JOIN issue_statuses s ON s.project_id=$1 AND s.position=1+n%3
    JOIN issue_priorities p ON p.position=1+n%5`,[f.main.id,f.admin.id,f.member.id,count,epic.id,start,end]);
  }
  for (let start=1;start<=count/2-30;start+=10000) {
    const end=Math.min(start+9999,count/2-30);
    await pool.query(`UPDATE issues child SET parent_id=parent.id FROM issues parent
      WHERE child.project_id=$1 AND parent.project_id=$1 AND child.number BETWEEN $3 AND $4
        AND parent.number=child.number+$2::int/2`,[f.main.id,count,start,end]);
    await pool.query(`INSERT INTO issue_links(source_id,target_id,kind)
      SELECT child.id,parent.id,'blocks' FROM issues child JOIN issues parent ON parent.id=child.parent_id
      WHERE child.project_id=$1 AND child.number%2=0 AND child.number BETWEEN $2 AND $3`,[f.main.id,start,end]);
  }
  await pool.query(`INSERT INTO issue_comments(issue_id,author_id,body)
    SELECT id,$2,'Пересчёт выполнен по акту передачи № '||number FROM issues
    WHERE project_id=$1 AND number%5=0`,[f.main.id,f.member.id]);
  await pool.query('UPDATE issue_counters SET last_number=$2 WHERE project_id=$1',[f.main.id,count]);
  await pool.query('ANALYZE issues, issue_links, issue_comments');
  return epic.id;
}

function memory() {
  global.gc?.();
  const {rss,heapUsed,external} = process.memoryUsage();
  const mib = (bytes:number)=>Number((bytes/(1024*1024)).toFixed(1));
  return {rss:mib(rss),heap:mib(heapUsed),external:mib(external)};
}

async function download(f:Fixture,onIssue?:(seen:number,current:Value)=>Promise<void>|void) {
  const res = await f.request(f.admin,transferPath(f.main.id)+'/archive?mode=project');
  assert.equal(res.status,200,res.ok ? undefined : await res.text());
  let issueCount=0, recordCount=0, pastHalfParents=0, linkCount=0, newestParent=0;
  let terminal:Value|undefined;
  const issues = new Set<number>();
  const references = new Set<number>();
  for await (const item of archiveLines(res.body!)) {
    const value = item as Value;
    assert.equal(terminal,undefined,'record after terminal row');
    if (value.end || value.error) terminal=value;
    if (value.kind) recordCount++;
    if (value.kind==='link') {
      linkCount++;
      if (value.data?.target) references.add(value.data.target);
    }
    if (value.kind==='issue') {
      const issue = value.data!;
      assert.ok(!issues.has(issue.number),'Issue was emitted twice');
      issues.add(issue.number);
      if (issue.parentNumber!==null) {
        references.add(issue.parentNumber);
        newestParent = Math.max(newestParent,issue.parentNumber);
      }
      issueCount++;
      if ((value.data?.parentNumber ?? 0)>100000) pastHalfParents++;
      const pending=onIssue?.(issueCount,value);
      if (pending) await pending;
    }
  }
  assert.ok(terminal,'stream ended silently');
  if (terminal.end) {
    assert.equal(terminal.records,recordCount);
    for (const reference of references) assert.ok(issues.has(reference),'Missing issue '+reference);
  }
  return {issueCount,recordCount,pastHalfParents,linkCount,newestParent,terminal};
}

async function edit(f:Fixture,count:number,epicType:string,step:number,structural:boolean) {
  const number=count-20+(step%20);
  let body:unknown = {title:'Сверить рейс, редакция '+step};
  if (structural) {
    const parent=await response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{
      title:'Новая партия № '+step,typeId:epicType,
    }),201);
    assert.ok(Number(parent.key.split('-')[1])>count);
    body={parentId:parent.id};
  }
  await response(await f.request(f.admin,'/issues/SHIP-'+number,'PATCH',body),200);
}

async function attempt(f:Fixture,count:number,epicType:string,structural:boolean) {
  let stop=false,writes=0;
  let writer:Promise<void>|undefined;
  let resolveFirst:()=>void;
  let rejectFirst:(reason:unknown)=>void;
  const first=new Promise<void>((resolve,reject)=>{resolveFirst=resolve;rejectFirst=reject;});
  try {
    const archive=await download(f,(seen)=>{
      if (seen!==1) return;
      writer=(async()=>{
        for (let step=0;!stop;step++) {
          await edit(f,count,epicType,step,structural);
          writes++;
          if (step===0) resolveFirst();
          await delay(250);
        }
      })().catch(error=>{rejectFirst(error);throw error;});
      void writer.catch(()=>{});
      return first;
    });
    return {archive,writes};
  } finally {stop=true;await writer;}
}

for (const count of [6000,200000]) test('completes all three exports of a continuously edited project with '+count+' issues',{timeout:1200000},async t=>{
  const f=await issueFixture(t);
  const epicType=await seed(f,count);
  const samples:Record<string,ReturnType<typeof memory>>={before:memory()};
  const checkpoints = new Set([1,Math.floor(count/4),Math.floor(count/2),Math.floor(count*3/4),count]);
  const peak=await download(f,(seen)=>{if(checkpoints.has(seen)) samples[seen]=memory();});
  assert.equal(peak.terminal.end,true);
  assert.equal(peak.issueCount,count);
  assert.equal(peak.linkCount,count/4-15);
  samples.after=memory();
  t.diagnostic('quiescent archive and process memory in MiB '+JSON.stringify({peak,samples,hwmKiB:process.resourceUsage().maxRSS}));
  const titles=await attempt(f,count,epicType,false);
  assert.ok(titles.writes>0);
  assert.equal(titles.archive.terminal.end,true);
  t.diagnostic('ongoing title edits '+JSON.stringify(titles));
  let completed=0,changed=0;
  for(let trial=1;trial<=3;trial++) {
    const {rows:[watermark]} = await f.db.pool.query<{last_number:number}>(
      'SELECT last_number FROM issue_counters WHERE project_id=$1',[f.main.id]);
    assert.ok(watermark);
    const result=await attempt(f,count,epicType,true);
    assert.ok(result.writes>0);
    if(result.archive.terminal.end) {
      assert.ok(result.archive.issueCount>=watermark.last_number);
      assert.ok(result.archive.newestParent>watermark.last_number,'The new epic is absent from the archive');
      completed++;
    }
    else {
      assert.equal(result.archive.terminal.error?.code,'SITE_PROJECT_EXPORT_CHANGED');
      changed++;
    }
    t.diagnostic('ongoing epic edits trial '+trial+' '+JSON.stringify(result));
  }
  assert.equal(completed,3,`${changed}/3 archives ended with a project change`);
  const retry=await download(f);
  assert.equal(retry.terminal.end,true);
  assert.ok(retry.issueCount>count);
  t.diagnostic('summary '+JSON.stringify({count,completed,changed,quiescentRetry:retry,samplesAfterRetry:memory()}));
  if(count===6000) {
    await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
    const maintenance='/admin/site-export/maintenance';
    const old=await response<{revision:string;message:string;enabled:boolean}>(await f.request(f.admin,maintenance),200);
    const live=await response<typeof old>(await f.request(f.admin,maintenance,'PUT',{...old,enabled:true}),200);
    try {
      const during=await download(f);
      assert.equal(during.terminal.end,true);
      assert.equal(during.issueCount,retry.issueCount);
      t.diagnostic('maintenance mode can export as site administrator: '+JSON.stringify(during));
    } finally { await response(await f.request(f.admin,maintenance,'PUT',{...live,enabled:false}),200); }
  }
});
