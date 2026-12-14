import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createWriteStream} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {test,type TestContext} from 'node:test';
import {importJobSchema,importSettingsSchema} from '@taskcup/shared';
import {issueFixture,response,type IssueTestUser} from './issues-fixture';

const MiB = 1024*1024;
const cases = [
  {format:'json',mib:95,compound:true}, {format:'json',mib:300,compound:true},
  {format:'json',mib:95,compound:false}, {format:'json',mib:300,compound:false},
  {format:'trello',mib:95,compound:false},
] as const;

type MemoryCase = (typeof cases)[number];
type Fixture = Awaited<ReturnType<typeof issueFixture>>;

async function file(t:TestContext,{format,mib,compound}:MemoryCase) {
  const directory = await mkdtemp(join(tmpdir(),'taskcup-import-memory-'));
  t.after(() => rm(directory,{force:true,recursive:true}));
  const path = join(directory,'export.json');
  const output = createWriteStream(path);
  let bytes = 0;
  async function put(value:string) {
    bytes += Buffer.byteLength(value);
    if (!output.write(value)) await once(output,'drain');
  }
  const project = mib===95 ? {key:'BIGA',name:'Большой перенос'} : {key:'BIGB',name:'Большой перенос Б'};
  const listId = (index:number) => 'l0000000000000000000000'+index;
  const board = {id:'b1',name:'Доска',lists:['Бэклог','В работе','Готово'].map((name,index) => ({id:listId(index),name})),members:[],actions:[]};
  await put(compound ? '{"projects":['+JSON.stringify(project).slice(0,-1)+',"issues":[' : format==='json'
    ? '{"issues":[' : JSON.stringify(board).slice(0,-1)+',"cards":[');
  let rows = 0;
  while (bytes < mib*MiB) {
    const title = `Сверить накладную № ${4875+rows}`;
    const description = `Получатель: ${rows%2?'Петров':'Кузнецова'}. Маршрут ${rows%293}, окно ${rows%8+9}:00. Склад ждёт подтверждения от экспедитора.`;
    const label = ['склад','сверка','доставка'][rows%3];
    const row = format === 'json' ? {title,sourceId:`s-${rows}`,description,labels:[label],
      comments:rows%4===0 ? [{body:`Клиент просил перезвонить после 15:00 · рейс ${rows}`,createdAt:'2025-03-01T10:00:00Z'}] : undefined}
      : {id:`c${rows.toString(16).padStart(24,'0')}`,name:title,desc:description,idList:listId(rows%3),labels:[{name:label}],idMembers:[]};
    await put((rows ? ',' : '')+JSON.stringify(row));
    rows++;
  }
  await put(compound ? ']}]}' : ']}');
  output.end();
  await once(output,'finish');
  return {path,rows};
}

function sample() {
  const base = process.memoryUsage.rss();
  let peak = base;
  const heap = {base:process.memoryUsage(),peakHeap:0,peakExternal:0};
  const timer = setInterval(() => {
    peak = Math.max(peak,process.memoryUsage.rss());
    const usage = process.memoryUsage();
    heap.peakHeap = Math.max(heap.peakHeap,usage.heapUsed);
    heap.peakExternal = Math.max(heap.peakExternal,usage.external+usage.arrayBuffers);
  },25);
  return () => {
    clearInterval(timer);
    global.gc?.();
    const after = process.memoryUsage();
    console.log('# memory detail',JSON.stringify({
      heapBase:Math.round(heap.base.heapUsed/MiB),heapPeak:Math.round(heap.peakHeap/MiB),heapAfterGc:Math.round(after.heapUsed/MiB),
      externalBase:Math.round((heap.base.external+heap.base.arrayBuffers)/MiB),externalPeak:Math.round(heap.peakExternal/MiB),
      rssAfterGc:Math.round(after.rss/MiB),rssBase:Math.round(base/MiB)}));
    return {base,peak:Math.max(peak,process.memoryUsage.rss())};
  };
}

const delta = ({base,peak}:{base:number;peak:number}) => (peak-base)/MiB;

async function upload(url:string,cookie:string,format:string,path:string) {
  // The client has its own process so multipart serialization and file reads do
  // not contribute to the application RSS measured in this test process.
  const peer = spawn(process.execPath,['--import','tsx',require.resolve('./fixtures/import-memory-upload')],{
    stdio:['pipe','pipe','inherit'],
  });
  const closed = once(peer,'close');
  peer.stdin.end(JSON.stringify({path,url,cookie,format}));
  let output = '';
  for await (const chunk of peer.stdout.setEncoding('utf8') as AsyncIterable<string>) output += chunk;
  const [code] = await closed as [number];
  assert.equal(code,0,'The isolated multipart client failed');
  const result = JSON.parse(output) as {status:number;body:string};
  return new Response(result.body,{status:result.status});
}

async function wait(f:Fixture,user:IssueTestUser,url:string,wanted:'ready'|'completed') {
  for (;;) {
    const job = importJobSchema.parse(await response(await f.request(user,url),200));
    if (job.state === wanted || job.state === 'failed' || job.state === 'cancelled') return job;
    await sleep(500);
  }
}

// IMPORT_MEMORY_CASES narrows a run to named cases such as trello-95 or compound-json-300.
const selected = process.env.IMPORT_MEMORY_CASES?.split(',').filter(Boolean);
for (const options of cases) {
  const {format,mib,compound} = options;
  const name = `${compound ? 'compound-' : ''}${format}-${mib}`;
  test(`Import RSS stays within 150 MiB on ${mib} MiB ${compound ? 'compound ' : ''}${format}`,{
    timeout:3_600_000,skip:process.env.IMPORT_MEMORY_RUN !== '1' || (selected?.length ? !selected.includes(name) : false),
  },async t => {
    const fixture = await file(t,options);
    const f = await issueFixture(t);
    const admin = await f.user('Администратор переноса');
    await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[admin.id]);
    if (mib > 100) {
      const settings = importSettingsSchema.parse(await response(await f.request(admin,'/imports/settings'),200));
      await response(await f.request(admin,'/imports/settings','PUT',{...settings,maxFileBytes:512*MiB}),200);
    }
    const user = compound ? admin : f.member;
    const route = compound ? '/imports/jobs' : `/projects/${f.main.id}/imports/jobs`;
    global.gc?.();
    const stopUpload = sample();
    let stopPreview:ReturnType<typeof sample>|undefined;
    try {
      const job = importJobSchema.parse(await response(await upload(f.base+route,user.cookie,format,fixture.path),202));
      const uploaded = stopUpload();
      stopPreview = sample();
      const url = `${route}/${job.id}`;
      const ready = await wait(f,user,url,'ready');
      const preview = stopPreview();
      const previewRss = delta({base:uploaded.base,peak:Math.max(uploaded.peak,preview.peak)});
      t.diagnostic(`upload RSS +${delta(uploaded).toFixed(1)} MiB, validation +${delta(preview).toFixed(1)} MiB, combined +${previewRss.toFixed(1)} MiB, ${ready.state}, ${ready.report?.valid ?? 0}/${fixture.rows} rows`);
      assert.equal(ready.state,'ready',ready.errorCode ?? undefined);
      assert.equal(ready.report?.valid,fixture.rows);
      assert.ok(previewRss <= 150,`Preview RSS grew by ${previewRss.toFixed(1)} MiB`);
      if (process.env.IMPORT_MEMORY_WRITE !== '1') return;
      global.gc?.();
      const stopWrite = sample();
      try {
        await response(await f.request(user,url+'/run','POST'),202);
        const done = await wait(f,user,url,'completed');
        const writing = stopWrite();
        const writeRss = delta(writing);
        const totalRss = delta({base:uploaded.base,peak:Math.max(uploaded.peak,preview.peak,writing.peak)});
        t.diagnostic(`write RSS +${writeRss.toFixed(1)} MiB, entire import +${totalRss.toFixed(1)} MiB, ${done.state}, ${done.created}/${fixture.rows} rows`);
        assert.equal(done.state,'completed',done.errorCode ?? undefined);
        assert.equal(done.created,fixture.rows);
        assert.ok(writeRss <= 150,`Write RSS grew by ${writeRss.toFixed(1)} MiB`);
        assert.ok(totalRss <= 150,`Import RSS grew by ${totalRss.toFixed(1)} MiB overall`);
      } finally { stopWrite(); }
    } finally { stopUpload(); stopPreview?.(); }
  });
}
