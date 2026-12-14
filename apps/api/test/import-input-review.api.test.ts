import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {ImportPreview, ImportSavedMapping} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

const mapping = {version:1,delimiter:',',columns:[
  {index:0,header:'Тема',field:'title'}, {index:1,header:'Исполнитель',field:'assignee'},
]};

test('Legacy import preview enforces envelope, byte, row and nesting limits',async t => {
  const f = await issueFixture(t);
  const path = '/projects/'+f.main.id+'/imports/preview';
  const csv = (content:string) => f.request(f.member,path,'POST',{format:'csv',content});
  const json = (content:string) => f.request(f.member,path,'POST',{format:'json',content});
  const raw = (body:string, type = 'application/json') => fetch(f.base+path,{method:'POST',
    headers:{cookie:f.member.cookie,origin:'http://taskcup.test','x-taskcup-request':'1','content-type':type},body,
  });

  await rejected(await csv('Тема\n'+'Я'.repeat(100_000)),413,'PAYLOAD_TOO_LARGE');
  await rejected(await csv('Тема\n'+'x'.repeat(61*1024)),400,'INVALID_INPUT');
  for (const body of ['{"format":','[]','null'])
    await rejected(await raw(body),400,'INVALID_INPUT');
  for (const type of ['text/plain','text/csv'])
    await rejected(await raw('Тема\nОбновить маршрут',type),400,'INVALID_INPUT');
  for (const input of [{format:'csv',content:42},{format:'xml',content:'<tasks/>'}])
    await rejected(await f.request(f.member,path,'POST',input),400,'INVALID_INPUT');

  await rejected(await csv('Тема\n'+'а\n'.repeat(10_001)),400,'IMPORT_INVALID_CSV');
  const nested = '['.repeat(20_000)+']'.repeat(20_000);
  await rejected(await json('{"issues":['+nested+']}'),400,'IMPORT_INVALID_JSON');
  await rejected(await json('{"issues":[{"title":"Приёмка","labels":'+nested+'}]}'),400,'IMPORT_INVALID_JSON');
  await rejected(await f.request(f.member,'/imports/preview','POST',{format:'json',content:'{}'}),403,'FORBIDDEN');
});

test('Legacy preview handles CR CSV, BOM headers and unsafe text without persisting rows',async t => {
  const f = await issueFixture(t);
  const path = '/projects/'+f.main.id+'/imports/preview';
  const csv = (content:string) => f.request(f.member,path,'POST',{format:'csv',content});
  const json = (content:string) => f.request(f.member,path,'POST',{format:'json',content});

  const cr = await response<ImportPreview>(await csv('Тема\rПриёмка\rПеренос\r'),200);
  assert.deepEqual(cr.columns,['Тема']);
  assert.equal(cr.total,2);
  assert.deepEqual(cr.problems,[]);
  const headers = await response<ImportPreview>(await csv('\uFEFFТема,Исполнитель'),200);
  assert.deepEqual(headers.columns,['Тема','Исполнитель']);
  assert.equal(headers.total,0);
  for (const input of ['Тема\n"Приёмка" \n','Тема\nПриёмка\u0000',
    '<img src=x onerror=alert(1)>,=HYPERLINK("https://example.test")\nТема,Склад'])
    await rejected(await csv(input),400,'IMPORT_INVALID_CSV');

  await rejected(await json('{"issues":[{"title":"Приёмка","__proto__":{"admin":true}}],"__proto__":{"x":1}}'),400,'INVALID_INPUT');
  const invalid = await response<ImportPreview>(await json('{"issues":[{"title":"\\ud800"}]}'),200);
  assert.equal(invalid.valid,0);
  assert.deepEqual(invalid.problems,[{row:1,field:'title',code:'INVALID_FIELD'}]);

  const {rows:[outsider]} = await f.db.pool.query<{email:string}>('SELECT email FROM users WHERE id=$1',[f.outsider.id]);
  const outsideProject = 'Тема,Исполнитель\nПриёмка,нет-'+randomUUID()+'@example.test\nПеренос,'+outsider!.email;
  const references = await response<ImportPreview>(await f.request(f.member,path,'POST',
    {format:'csv',content:outsideProject,mapping}),200);
  assert.equal(references.valid,0);
  assert.deepEqual(references.problems,[2,3].map(row => ({row,field:'assignee',code:'UNKNOWN_REFERENCE'})));
  assert.equal((await f.db.pool.query('SELECT FROM issues WHERE project_id=$1',[f.main.id])).rowCount,0);
});

test('Saved mappings reject bad cursors, identifiers and versions and admit only one concurrent create',async t => {
  const f = await issueFixture(t);
  const path = '/projects/'+f.main.id+'/imports/mappings';
  const input = {name:'Приёмка на складе',mapping};
  for (const name of ['Склад\u0000Юг','Склад\ud800Юг'])
    await rejected(await f.request(f.member,path,'POST',{...input,name}),400,'INVALID_INPUT');
  for (const query of ['cursor=zzz','limit=-5'])
    await rejected(await f.request(f.member,path+'?'+query),400,'INVALID_INPUT');

  const responses = await Promise.all(Array.from({length:5},() => f.request(f.member,path,'POST',input)));
  assert.deepEqual(responses.map(result => result.status).sort(),[201,409,409,409,409]);
  const saved = await response<ImportSavedMapping>(responses.find(result => result.status===201)!,201);
  for (const conflict of responses.filter(result => result.status!==201)) await rejected(conflict,409,'CONFLICT');
  assert.equal(saved.version,1);
  assert.deepEqual(saved.mapping,mapping);
  const list = await response<{items:ImportSavedMapping[]}>(await f.request(f.member,path),200);
  assert.deepEqual(list.items,[saved]);
  const second = await response<ImportSavedMapping>(
    await f.request(f.member,path,'POST',{...input,name:'Сортировка на складе'}),201,
  );
  const item = path+'/'+saved.id;
  await rejected(await f.request(f.member,item,'PUT',{...input,name:'Приёмка на Севере',version:2_147_483_647}),409,'CONFLICT');
  await rejected(await f.request(f.member,item,'PUT',{...input,name:second.name,version:saved.version}),409,'CONFLICT');
  for (const query of ['', '?version=abc','?version=1&version=2'])
    await rejected(await f.request(f.member,item+query,'DELETE'),400,'INVALID_INPUT');
  await rejected(await f.request(f.member,path+'/мусор?version=1','DELETE'),400,'INVALID_INPUT');

  const foreign = await response(await f.request(f.admin,item+'?version=1','DELETE'),404);
  const missing = await response(await f.request(f.admin,path+'/'+randomUUID()+'?version=1','DELETE'),404);
  assert.deepEqual(foreign,missing);
  const hidden = await response(await f.request(f.outsider,path),404);
  assert.deepEqual(hidden,await response(await f.request(f.outsider,'/projects/'+randomUUID()+'/imports/mappings'),404));
  await rejected(await f.request(f.viewer,path),403,'FORBIDDEN');

  const large = {version:1,delimiter:',',columns:Array.from({length:4},(_,index) => ({
    index,header:'Колонка '+index,field:index ? 'labels' : 'title',
    values:Array.from({length:100},(_,value) => ({from:'Метка '+value,to:'Тарифный маршрут '.repeat(5)+value})),
  }))};
  const configured = await response<ImportSavedMapping>(await f.request(f.member,path,'POST',
    {name:'Шаблон с заменами',mapping:large}),201);
  assert.deepEqual(configured.mapping,large);
  const after = await response<{items:ImportSavedMapping[]}>(await f.request(f.member,path),200);
  assert.equal(after.items.length,3);
  assert.deepEqual(after.items.find(entry => entry.id===saved.id),saved);
  const {rows:audit} = await f.db.pool.query<{object_name:string}>(
    "SELECT object_name FROM audit_entries WHERE object_id=$1 AND method='POST'",[saved.id],
  );
  assert.deepEqual(audit,[{object_name:input.name}]);
});
