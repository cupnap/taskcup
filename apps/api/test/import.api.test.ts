import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {ImportPreview, IssueOptions} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

const mapping = {
  version: 1,
  delimiter: ';',
  columns: [
    {index: 0, header: 'Тема', field: 'title'},
    {index: 1, header: 'Описание', field: 'description'},
    {index: 2, header: 'Метка', field: 'labels'},
    {index: 3, header: 'Метка', field: 'labels'},
  ],
};
const csv = '\uFEFFТема;Описание;Метка;Метка\r\n"Проверить доставку; курьер";"Строка\nс ""кавычками""";доставка;проверка\r\n;Без названия;;\r\n';

test('CSV dry-run detects duplicate headers, maps by position, and makes no issue writes', async t => {
  const f = await issueFixture(t);
  const path = `/projects/${f.main.id}/imports/preview`;
  const before = await f.db.pool.query('SELECT id,key,last_number FROM projects JOIN issue_counters ON id=project_id');
  const inspected = await response<{columns:string[]; total:number}>(await f.request(f.member,path,'POST',
    {format:'csv',content:csv,delimiter:';'}),200);
  assert.deepEqual(inspected.columns,['Тема','Описание','Метка','Метка']);
  assert.equal(inspected.total,2);
  const checked = await response<{valid:number; problems:unknown[]}>(await f.request(f.member,path,'POST',
    {format:'csv',content:csv,mapping}),200);
  assert.equal(checked.valid,1);
  assert.deepEqual(checked.problems,[{row:3,field:'title',code:'INVALID_FIELD'}]);
  assert.deepEqual((await f.db.pool.query('SELECT id,key,last_number FROM projects JOIN issue_counters ON id=project_id')).rows,before.rows);
  await rejected(await f.request(f.viewer,path,'POST',{format:'csv',content:csv}),403,'FORBIDDEN');
  const hidden = await response(await f.request(f.outsider,path,'POST',{format:'csv',content:csv}),404);
  const missing = await response(await f.request(f.outsider,`/projects/${randomUUID()}/imports/preview`,'POST',{format:'csv',content:csv}),404);
  assert.deepEqual(hidden,missing);
  await rejected(await f.request(f.member,'/projects/мусор/imports/preview','POST',{format:'csv',content:csv}),400,'INVALID_INPUT');
  await rejected(await f.request(f.member,path,'POST',{format:'csv',content:'Title\n"unterminated'}),400,'IMPORT_INVALID_CSV');
  await rejected(await f.request(f.member,path,'POST',{format:'csv',content:csv,delimiter:',',mapping}),400,'IMPORT_MAPPING_MISMATCH');
});

test('Project JSON dry-run resolves in-file references and rejects circular parents and project fields',async t => {
  const f = await issueFixture(t);
  const path = `/projects/${f.main.id}/imports/preview`;
  const issues = [
    {sourceId:'1',title:'Подготовить выпуск'},
    {sourceId:'2',title:'Проверить выпуск',parent:'1'},
    {sourceId:'3',title:'Цикл',parent:'4'},
    {sourceId:'4',title:'Цикл',parent:'3'},
    {sourceId:'5',title:'Без родителя',parent:'missing'},
  ];
  const checked = await response<{valid:number; problems:unknown[]}>(await f.request(f.member,path,'POST',
    {format:'json',content:JSON.stringify({issues})}),200);
  assert.equal(checked.valid,2);
  assert.deepEqual(checked.problems,[
    {row:3,field:'parent',code:'CIRCULAR_REFERENCE'},
    {row:4,field:'parent',code:'CIRCULAR_REFERENCE'},
    {row:5,field:'parent',code:'UNKNOWN_REFERENCE'},
  ]);
  await rejected(await f.request(f.member,path,'POST',{format:'json',content:'{"issues":[}'}),400,'IMPORT_INVALID_JSON');
  await rejected(await f.request(f.member,path,'POST',
    {format:'json',content:JSON.stringify({projects:[{key:'NO',name:'Чужой проект'}]})}),400,'INVALID_INPUT');
});

test('External system preview validates administrative JSON entities and withholds source values',async t => {
  const f = await issueFixture(t);
  const administrator = await f.user('Администратор импорта');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[administrator.id]);
  const input = {format:'json',content:JSON.stringify({
    users:[{email:'external-user@example.test',name:'Наталья Сергеева'}],
    projects:[{key:'EXT',name:'Миграция',components:[{name:'Клиенты'}],versions:[{name:'2026.11'}],issues:[
      {sourceId:'42',title:'Обновить доставку',reporter:'external-user@example.test',
        comments:[{body:'Согласовано'}],worklogs:[{seconds:3600,startedAt:'2026-11-30T12:00:00+02:00'}]},
      {sourceId:'43',title:'Проверить данные',worklogs:[{seconds:-1,startedAt:'private-diagnostic-value'}]},
    ]}],
    links:[{from:'42',to:'43',type:'blocks'}],
  })};
  await rejected(await f.request(f.admin,'/imports/preview','POST',input),403,'FORBIDDEN');
  const report = await response<{valid:number; entities:unknown; problems:unknown[]}>(await f.request(administrator,'/imports/preview','POST',input),200);
  assert.equal(report.valid,1);
  assert.deepEqual(report.entities,{projects:1,users:1,components:1,versions:1,links:1,comments:1,worklogs:2});
  assert.deepEqual(report.problems,[{row:2,field:'worklogs',code:'INVALID_FIELD'}]);
  assert.doesNotMatch(JSON.stringify(report),/external-user|private-diagnostic-value|Обновить доставку/);
  assert.equal((await f.db.pool.query("SELECT FROM projects WHERE key='EXT'")).rowCount,0);
});

test('Saved CSV mappings round-trip, isolate owners and scopes, and reject a concurrent stale update',async t => {
  const f = await issueFixture(t);
  const path = `/projects/${f.main.id}/imports/mappings`;
  const input = {name:'Сопоставление поставок',mapping};
  const saved = await response<{id:string; version:number; mapping:unknown}>(await f.request(f.member,path,'POST',input),201);
  assert.equal(saved.version,1);
  assert.deepEqual(saved.mapping,mapping);
  const list = await response<{items:unknown[]}>(await f.request(f.member,path),200);
  assert.equal(list.items.length,1);
  const empty = await response<{items:unknown[]}>(await f.request(f.admin,path),200);
  assert.deepEqual(empty.items,[]);
  const item = path+'/'+saved.id;
  const foreign = await response(await f.request(f.admin,item,'PUT',{...input,version:1}),404);
  const missing = await response(await f.request(f.admin,path+'/'+randomUUID(),'PUT',{...input,version:1}),404);
  assert.deepEqual(foreign,missing);
  await rejected(await f.request(f.member,path+'/мусор','PUT',{...input,version:1}),400,'INVALID_INPUT');
  const results = await Promise.all(['Поставка А','Поставка Б'].map(name =>
    f.request(f.member,item,'PUT',{...input,name,version:1})));
  assert.deepEqual(results.map(result => result.status).sort(),[200,409]);
  const updated = await response<{version:number}>(results.find(result => result.status===200)!,200);
  assert.equal(updated.version,2);
  await rejected(await f.request(f.member,item+'?version=1','DELETE'),409,'CONFLICT');
  await response(await f.request(f.member,item+'?version=2','DELETE'),204);
  assert.equal((await f.db.pool.query("SELECT FROM audit_entries WHERE object_id=$1 AND action='import.project'",[saved.id])).rowCount,3);
});

test('CSV maps source values into the project catalogue and reports every malformed row within a bounded response',async t => {
  const f = await issueFixture(t);
  const {priorities} = await response<IssueOptions>(await f.request(f.member,f.options),200);
  const longFile = ['Тема,Приоритет', ...Array.from({length:1400},(_,index) => `Задача ${index},приёмка`),
    ...Array.from({length:105},() => 'я')].join('\n');
  const report = await response<ImportPreview>(await f.request(f.member,`/projects/${f.main.id}/imports/preview`,'POST',{
    format:'csv',content:longFile,mapping:{version:1,delimiter:',',columns:[
      {index:0,header:'Тема',field:'title'},
      {index:1,header:'Приоритет',field:'priority',values:[{from:'приёмка',to:priorities[0]!.id}]},
    ]},
  }),200);
  assert.equal(report.total,1505);
  assert.equal(report.valid,1400);
  assert.equal(report.problemCount,105);
  assert.equal(report.problems.length,100);
  assert.deepEqual(report.problems[0],{row:1402,code:'COLUMN_COUNT'});
});

test('External CSV counts shared components and versions once per project and checks work item key format',async t => {
  const f = await issueFixture(t);
  const administrator = await f.user('Администратор CSV');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[administrator.id]);
  const headers = ['Тема','Ключ проекта','Название проекта','Ключ задачи','Компонент','Версия','Комментарий'];
  const fields = ['title','projectKey','projectName','issueKey','components','versions','comments'];
  const content = [headers.join(','),
    'Подготовка,IM,Перевозки,,Курьер,Ноябрь,Согласовано',
    'Проверка,IM,Перевозки,SHIP+12,Курьер,Ноябрь,Проверено',
    'Приёмка,IM,Перевозки,,Склад,Ноябрь,',
  ].join('\n');
  const report = await response<ImportPreview>(await f.request(administrator,'/imports/preview','POST',{
    format:'csv',content,mapping:{version:1,delimiter:',',columns:headers.map((header,index) => ({index,header,field:fields[index]}))},
  }),200);
  assert.equal(report.valid,2);
  assert.deepEqual(report.entities,{projects:1,users:0,components:2,versions:1,links:0,comments:2,worklogs:0});
  assert.deepEqual(report.problems,[{row:3,field:'issueKey',code:'INVALID_FIELD'}]);
});
