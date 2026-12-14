import assert from 'node:assert/strict';
import {openAsBlob} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {test} from 'node:test';
import {ZipFile} from 'yazl';
import {importJobSchema,importSettingsSchema,type ImportJob} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';
import {writeMondayWorkbook} from './fixtures/import-monday-workbook';
import {captureWorkbookHeap} from './import-parser-heap-capture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
const MiB = 1024*1024;
const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const packages = 'http://schemas.openxmlformats.org/package/2006/relationships';
const cell = (value:string) => `<c t="inlineStr"><is><t>${value}</t></is></c>`;

async function workbook(rows:number,unusedStrings = 0) {
  const archive = new ZipFile();
  const parts:Record<string,string> = {
    '_rels/.rels':`<Relationships xmlns="${packages}"><Relationship Id="root" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml':`<workbook xmlns="${ns}" xmlns:r="${rel}"><sheets><sheet name="Склад" sheetId="1" r:id="sheet1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels':`<Relationships xmlns="${packages}">
      <Relationship Id="sheet1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/>
      <Relationship Id="strings" Type="${rel}/sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
    'xl/sharedStrings.xml':`<sst xmlns="${ns}">${'<si><t>Неиспользуемая строка общего словаря книги</t></si>'.repeat(unusedStrings)}</sst>`,
    'xl/worksheets/sheet1.xml':`<worksheet xmlns="${ns}"><sheetData><row>${cell('Склад')}</row><row>${cell('Поставки')}</row>
      <row>${cell('Name')}${cell('Status')}</row>${Array.from({length:rows},(_,index) =>
      `<row>${cell('Поставка '+index)}${cell('Working on it')}</row>`).join('')}</sheetData></worksheet>`,
  };
  for (const [name,xml] of Object.entries(parts)) archive.addBuffer(Buffer.from(xml),name);
  archive.end();
  const chunks:Buffer[] = [];
  for await (const chunk of archive.outputStream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

async function validate(f:Fixture,content:Buffer|Blob):Promise<ImportJob> {
  const form = new FormData();
  form.set('file',Buffer.isBuffer(content) ? new Blob([Uint8Array.from(content)]) : content,'доска.xlsx');
  form.set('config',JSON.stringify({format:'monday',mode:'preview'}));
  const route = `/projects/${f.main.id}/imports/jobs`;
  const url = route+'/'+importJobSchema.parse(await response(await fetch(f.base+route,{method:'POST',
    headers:{cookie:f.member.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'},body:form}),202)).id;
  for (const until = Date.now()+540_000; Date.now()<until;) {
    const job = importJobSchema.parse(await response(await f.request(f.member,url),200));
    if (job.state === 'ready' || job.state === 'failed') return job;
    await sleep(100);
  }
  assert.fail('The workbook was not validated');
}

test('Workbook rows without numbers and unused shared strings count toward the administrator limits', {timeout:600_000}, async t => {
  const f = await issueFixture(t);
  const administrator = await f.user('Администратор переноса');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[administrator.id]);
  const settings = importSettingsSchema.parse(await response(await f.request(administrator,'/imports/settings'),200));
  assert.deepEqual([settings.maxUnpackedBytes,settings.maxSheetRows],[256*MiB,1_048_576]);
  assert.equal((await validate(f,await workbook(1500))).report?.valid,1500);

  const limited = importSettingsSchema.parse(await response(await f.request(administrator,'/imports/settings','PUT',
    {...settings,maxSheetRows:1000,maxUnpackedBytes:MiB}),200));
  assert.deepEqual([limited.maxSheetRows,limited.maxUnpackedBytes],[1000,MiB]);
  assert.equal((await validate(f,await workbook(990))).report?.valid,990);
  const rows = await validate(f,await workbook(1500));
  assert.deepEqual([rows.state,rows.errorCode],['failed','IMPORT_PARSE_LIMIT']);
  const strings = await validate(f,await workbook(10,40_000));
  assert.deepEqual([strings.state,strings.errorCode],['failed','IMPORT_WORKBOOK_UNPACKED_LIMIT']);
  const outsider = await f.request(f.member,'/imports/settings','PUT',{...limited,maxSheetRows:5});
  assert.equal(outsider.status,403);
});

test('The workbook parser keeps a bounded live heap as the number of rows quadruples',{timeout:600_000},async t => {
  const f = await issueFixture(t);
  const captures = captureWorkbookHeap(t);
  const directory = await mkdtemp(join(tmpdir(),'taskcup-workbook-heap-'));
  t.after(() => rm(directory,{force:true,recursive:true}));
  const heaps = [];
  for (const rows of [6000,24000]) {
    const path = join(directory,`workbook-${rows}.xlsx`);
    await writeMondayWorkbook(path,{rows,withUpdates:true});
    const job = await validate(f,await openAsBlob(path));
    assert.equal(job.state,'ready',job.errorCode ?? undefined);
    assert.equal(job.report?.valid,rows);
    assert.equal(job.report?.entities.comments,rows);
    assert.equal(captures.length,heaps.length+1);
    const heap = await captures.at(-1)!;
    for (const [phase,used] of Object.entries(heap)) t.diagnostic(`${rows} rows, ${phase}: ${(used/MiB).toFixed(2)} MiB live`);
    assert.equal(Object.keys(heap).length,6);
    heaps.push(heap);
  }
  const [small,large] = heaps;
  assert.ok(small && large);
  // Allow for small differences in compilation and GC between worker isolates.
  for (const phase of Object.keys(small) as (keyof typeof small)[]) {
    const growth = (large[phase]-small[phase])/MiB;
    assert.ok(growth <= 2,`${phase} retained ${growth.toFixed(2)} MiB across four times as many rows`);
  }
  // Leave at least 20 MiB of the 64 MiB old-generation budget available at startup.
  assert.ok(large.startup < 44*MiB,`Parser startup retains ${(large.startup/MiB).toFixed(2)} MiB`);
});

test('A 94.6 MiB monday workbook reports its expanded size limit and imports when the configured budget covers it',
  {timeout:1_200_000},async t => {
    const directory = await mkdtemp(join(tmpdir(),'taskcup-monday-workbook-'));
    t.after(() => rm(directory,{force:true,recursive:true}));
    const path = join(directory,'monday.xlsx');
    const workbook = await writeMondayWorkbook(path);
    t.diagnostic(`${(workbook.bytes/MiB).toFixed(1)} MiB on disk, ${(workbook.expanded/MiB).toFixed(2)} MiB expanded`);
    assert.ok(workbook.bytes > 94*MiB && workbook.bytes < 95*MiB);
    const f = await issueFixture(t);
    const admin = await f.user('Администратор переноса');
    await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[admin.id]);
    const settings = importSettingsSchema.parse(await response(await f.request(admin,'/imports/settings'),200));
    assert.ok(workbook.expanded > settings.maxUnpackedBytes);
    assert.ok(workbook.bytes < settings.maxFileBytes);
    const rejected = await validate(f,await openAsBlob(path));
    assert.deepEqual([rejected.state,rejected.errorCode],['failed','IMPORT_WORKBOOK_UNPACKED_LIMIT']);
    await response(await f.request(admin,'/imports/settings','PUT',{...settings,maxUnpackedBytes:260*MiB}),200);
    const accepted = await validate(f,await openAsBlob(path));
    assert.equal(accepted.state,'ready',accepted.errorCode ?? undefined);
    assert.equal(accepted.report?.valid,workbook.rows);
  });
