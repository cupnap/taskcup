import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {test} from 'node:test';
import {ZipFile} from 'yazl';
import {importJobSchema,type ImportJobOptions} from '@taskcup/shared';
import {issueFixture,response,type IssueTestUser} from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
async function submit(f:Fixture,user:IssueTestUser,route:string,format:ImportJobOptions['format'],source:string|Uint8Array) {
  const form = new FormData();
  form.set('config',JSON.stringify({format,mode:'import'}));
  form.set('file',new Blob([typeof source==='string' ? source : Uint8Array.from(source)]),'export');
  const start = importJobSchema.parse(await response(await fetch(f.base+route,{method:'POST',
    headers:{cookie:user.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'},body:form}),202));
  for (;;) {
    const job = importJobSchema.parse(await response(await f.request(user,`${route}/${start.id}`),200));
    if (job.state==='completed' || job.state==='failed' || job.state==='cancelled') return job;
    await sleep(50);
  }
}

test('Compound JSON resolves a late project header and orders distant parents ahead of children', {timeout:60_000},async t => {
  const f = await issueFixture(t);
  const admin = await f.user('Администратор переноса');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[admin.id]);
  const filler = Array.from({length:520},(_,index) => ({title:`Проверить накладную ${index+4893}`}));
  const data = {issues:[{projectKey:'IMPORTED',title:'Приёмка с дочерним рейсом',sourceId:'child',parent:'parent'}],
    projects:[{issues:[...filler,{title:'Маршрут поставщика',sourceId:'parent'}],key:'IMPORTED',name:'Мытищи · перевалочный склад'}],
    links:[{from:'child',to:'parent',type:'relates'}]};
  const job = await submit(f,admin,'/imports/jobs','json',JSON.stringify(data));
  assert.equal(job.state,'completed',JSON.stringify(job));
  assert.equal(job.created,522,JSON.stringify(job));
  assert.equal(job.report?.problemCount,0);
  const {rows:[child]} = await f.db.pool.query<{parent:string}>(`SELECT p.title AS parent FROM issues i JOIN issues p ON p.id=i.parent_id
    WHERE i.title='Приёмка с дочерним рейсом'`);
  assert.equal(child?.parent,'Маршрут поставщика');
});

test('Trello export resolves comments and lists declared after cards https://developer.atlassian.com/cloud/trello/rest/api-group-boards/',{timeout:30_000},async t => {
  const f = await issueFixture(t);
  const data = {cards:[{id:'card-1',name:'Принять груз из Пскова',idList:'list-1',idMembers:[],labels:[{name:'транзит'}]},
    {id:'card-2',name:'Повреждённая карточка',desc:'Неразрешённый символ\0в выгрузке'}],
    actions:[{type:'commentCard',data:{card:{id:'card-1'},text:'Рейс согласован на завтра'},date:'2025-03-01T10:00:00Z'}],
    lists:[{id:'list-1',name:'Этап поставки'}],members:[],id:'staging-board-3'};
  const job = await submit(f,f.member,`/projects/${f.main.id}/imports/jobs`,'trello',JSON.stringify(data));
  assert.equal(job.state,'completed',JSON.stringify(job));
  assert.equal(job.created,1,JSON.stringify(job));
  assert.deepEqual(job.report?.problems,[{row:2,field:'description',code:'INVALID_FIELD'}]);
  assert.equal((await f.db.pool.query(`SELECT 1 FROM issue_comments c JOIN issues i ON i.id=c.issue_id
    WHERE i.title='Принять груз из Пскова' AND c.body='Рейс согласован на завтра'`)).rowCount,1);
});

test('Bugzilla XML streams public descriptions and ignores the known external DTD URL https://www.bugzilla.org/docs/',{timeout:30_000},async t => {
  const f = await issueFixture(t);
  const data = `<?xml version="1.0"?><!DOCTYPE bugzilla SYSTEM "bugzilla.dtd">
    <bugzilla urlbase="https://bugs.example.test/"><bug><bug_id>837</bug_id><short_desc>Запасной датчик</short_desc>
    <long_desc><comment_count>0</comment_count><thetext><![CDATA[Заменить узел <flow>]]></thetext></long_desc>
    <long_desc isprivate="1"><thetext>Private</thetext></long_desc></bug></bugzilla>`;
  const job = await submit(f,f.member,`/projects/${f.main.id}/imports/jobs`,'bugzilla',data);
  assert.equal(job.state,'completed',JSON.stringify(job));
  assert.equal(job.created,1,JSON.stringify(job));
  const {rows:[issue]} = await f.db.pool.query<{description:string}>('SELECT description FROM issues WHERE title=$1',['Запасной датчик']);
  assert.equal(issue?.description,'Заменить узел <flow>');
});

async function workbook() {
  const archive = new ZipFile();
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const parts = {
    '_rels/.rels':`<Relationships><Relationship Id="root" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml':`<workbook xmlns:r="${rel}"><sheets><sheet name="Доставка" r:id="1"/><sheet name="Доставка-updates" r:id="2"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels':`<Relationships><Relationship Id="1" Type="${rel}/worksheet" Target="board.xml"/>
      <Relationship Id="2" Type="${rel}/worksheet" Target="updates.xml"/>
      <Relationship Id="3" Type="${rel}/sharedStrings" Target="shared.xml"/></Relationships>`,
    'xl/shared.xml':'<sst><si><t>Name</t></si><si><r><t>Партия </t></r><r><t>станков</t></r></si></sst>',
    'xl/board.xml':'<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="15"><c r="A15" t="s"><v>1</v></c></row></sheetData></worksheet>',
    'xl/updates.xml':`<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Item ID</t></is></c>
      <c r="B1" t="inlineStr"><is><t>Item Name</t></is></c><c r="C1" t="inlineStr"><is><t>Update Content</t></is></c></row>
      <row r="2"><c r="A2"><v>7512345678</v></c><c r="B2" t="s"><v>1</v></c>
      <c r="C2" t="inlineStr"><is><t>Упаковка проверена</t></is></c></row></sheetData></worksheet>`,
  };
  for (const [name,text] of Object.entries(parts)) archive.addBuffer(Buffer.from(text),name);
  archive.end();
  const buffers:Buffer[] = [];
  for await (const data of archive.outputStream as AsyncIterable<Buffer>) buffers.push(data);
  return Buffer.concat(buffers);
}

test('monday multipart XLSX joins streamed shared strings and updates https://support.monday.com/hc/en-us/articles/26989749858578-Export-from-monday-to-Excel',{timeout:30_000},async t => {
  const f = await issueFixture(t);
  const job = await submit(f,f.member,`/projects/${f.main.id}/imports/jobs`,'monday',await workbook());
  assert.equal(job.state,'completed',JSON.stringify(job));
  assert.equal(job.created,1,JSON.stringify(job));
  assert.equal((await f.db.pool.query(`SELECT 1 FROM issue_comments c JOIN issues i ON i.id=c.issue_id
    WHERE i.title='Партия станков' AND c.body='Упаковка проверена'`)).rowCount,1);
});

test('monday GraphQL export keeps paged board items and subitems https://developer.monday.com/api-reference/reference/items-page-other-types',{
  timeout:30_000,
},async t => {
  const f = await issueFixture(t);
  const input = {data:{boards:[{id:'36193',items_page:{cursor:null,items:[{id:'901',name:'Подготовить отчёт',
    column_values:[{id:'deadline',type:'date',text:'2025-06-22'}],subitems:[{id:'902',name:'Сверить накладную',subitems:[]}]}]}}]}};
  const job = await submit(f,f.member,`/projects/${f.main.id}/imports/jobs`,'monday',JSON.stringify(input));
  assert.equal(job.state,'completed',JSON.stringify(job));
  assert.equal(job.created,2,JSON.stringify(job));
  const {rows:[child]} = await f.db.pool.query<{parent:string}>(`SELECT p.title AS parent FROM issues i JOIN issues p ON p.id=i.parent_id
    WHERE i.title='Сверить накладную'`);
  assert.equal(child?.parent,'Подготовить отчёт');
});

test('Asana CSV resolves named parents across physical pages https://help.asana.com/s/article/project-importing-and-exporting',{
  timeout:60_000,
},async t => {
  const f = await issueFixture(t);
  const content = ['Task ID,Name,Parent Task','101,Проверить накладную,Склад',
    ...Array.from({length:525},(_,index) => `${102+index},Поставка ${index+1},`), '801,Склад,'].join('\r\n');
  const job = await submit(f,f.member,`/projects/${f.main.id}/imports/jobs`,'asana',content);
  assert.equal(job.state,'completed',JSON.stringify(job));
  assert.equal(job.created,527,JSON.stringify(job));
  const {rows:[child]} = await f.db.pool.query<{parent:string}>(`SELECT p.title AS parent FROM issues i JOIN issues p ON p.id=i.parent_id
    WHERE i.title='Проверить накладную'`);
  assert.equal(child?.parent,'Склад');
});
