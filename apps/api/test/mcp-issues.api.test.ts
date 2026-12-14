import assert from 'node:assert/strict';
import {test} from 'node:test';
import {issueFixture,response} from './issues-fixture';
import {issueToolClient} from './mcp-issues-client';

test('MCP returns TQL diagnostics using the locale of the token owner', async t => {
  const f = await issueFixture(t);
  const call = await issueToolClient(f, f.member, ['read']);
  await response(await f.request(f.member, '/profile', 'PATCH', {name: 'Lea Schmidt', language: 'de', theme: 'dark'}), 200);
  const diagnostic = await call<{code: string; message: string}>(
    'searchIssuesUsingTql', {tql: 'created > "2026-02-31"'}, false);
  assert.equal(diagnostic.code, 'TQL_INVALID');
  assert.match(diagnostic.message, /^Ungültiges Datum/);
});

test('MCP issue tools use project and issue permissions for reads, changes and related data',async t=>{
  const f=await issueFixture(t);
  const call=await issueToolClient(f,f.member);
  const {key:issueKey,id}=await call<{key:string;id:string}>('createIssue',{projectId:f.main.id,title:'Уточнить место разгрузки',description:'Только для диспетчера'});
  const other=await call<{key:string}>('createIssue',{projectId:f.main.id,title:'Согласовать маршрут'});
  const viewer=await issueToolClient(f,f.viewer);
  const outsider=await issueToolClient(f,f.outsider);
  assert.equal((await viewer<{description:string}>('getIssue',{issueKey})).description,'Только для диспетчера');
  const denied=await outsider('getIssue',{issueKey},false);
  assert.deepEqual(denied,await outsider('getIssue',{issueKey:'SHIP-904'},false));
  assert.deepEqual((await outsider<{items:unknown[]}>('searchIssuesUsingTql',{tql:'ORDER BY key'})).items,[]);
  await viewer('addCommentToIssue',{issueKey,body:'Запись запрещена'},false);
  await call('getIssue',{issueKey:'мусор'},false);
  await call('editIssue',{issueKey,fields:{}},false);
  await call('searchIssuesUsingTql',{tql:'project = ('},false);
  const body='Позвонить перед разгрузкой';
  const comment=await call<{id:string;version:number}>('addCommentToIssue',{issueKey,body});
  const property={issueKey,propertyKey:'dispatch.reference'};
  const value={dock:'Набережная',confirmed:false};
  await call('editEntityProperty',{...property,value});
  assert.deepEqual((await viewer<{value:unknown}>('getEntityProperty',property)).value,value);
  const comments=await viewer<{items:{body:string}[]}>('listIssueComments',{issueKey});
  assert.equal(comments.items[0]?.body,body);
  await call('addOrEditIssueComment',{issueKey,commentId:comment.id,version:comment.version,body:'Разгрузка подтверждена'});
  await call('editIssue',{issueKey,fields:{title:'Доставка подтверждена'}});
  assert.equal((await call<{items:{id:string}[]}>('searchIssuesUsingTql',{tql:'project = SHIP ORDER BY key',limit:1})).items.length,1);
  await call('createIssueLink',{issueKey,targetKey:other.key,type:'blocks'});
  assert.ok((await call<{items:unknown[]}>('getIssueLinks',{issueKey})).items.length);
  assert.ok((await call<{items:unknown[]}>('listIssueChangelogs',{issueKey})).items.length);
  assert.equal((await call<{watching:boolean}>('watchIssue',{issueKey,watching:false})).watching,false);
  assert.ok((await call<{id:string}[]>('listIssueTransitions',{issueKey})).length);
  assert.equal((await f.db.pool.query('SELECT count(*)::int AS n FROM issue_comments WHERE issue_id=$1',[id])).rows[0].n,1);
});

test('MCP destructive tools require the enabled group, the issue role and a write credential',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const call=await issueToolClient(f,f.member);
  const {key:issueKey}=await call<{key:string}>('createIssue',{projectId:f.main.id,title:'Удаление после архивации'});
  await call('deleteIssue',{issueKey},'unavailable');
  const get=await response<{version:number;groups:string[]}>(await f.request(f.admin,'/admin/mcp'),200);
  await response(await f.request(f.admin,'/admin/mcp','PUT',{...get,groups:[...get.groups,'delete']}),200);
  const read=await issueToolClient(f,f.admin,['read']);
  await read('deleteIssue',{issueKey},'insufficient_scope');
  const admin=await issueToolClient(f,f.admin);
  await call('deleteIssue',{issueKey},false);
  await admin('deleteIssue',{issueKey});
  await admin('getIssue',{issueKey},false);
});

test('changing classification hides issue data from MCP cards, TQL, links and history in an open session',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const other=await f.project('VAULT');
  const call=await issueToolClient(f,f.admin);
  const source=await call<{key:string}>('createIssue',{projectId:f.main.id,title:'Оформить поставку'});
  const target=await call<{key:string;id:string}>('createIssue',{projectId:other.id,title:'Стоимость закрытого договора'});
  const issueKey=source.key;
  await call('createIssueLink',{issueKey,type:'blocks',targetKey:target.key});
  assert.equal((await call<{items:unknown[]}>('getIssueLinks',{issueKey})).items.length,1);
  const policy=await response<{version:number}>(await f.request(f.admin,'/admin/policies'),200);
  const rule={name:'Внутренние договоры',blocks:['mcp'],projectIds:[],exceptProjectIds:[],classifications:['restricted']};
  await response(await f.request(f.admin,'/admin/policies','PUT',{...policy,dataRules:[rule]}),200);
  const path='/projects/'+other.id+'/classification';
  await response(await f.request(f.admin,path,'PUT',{classification:'restricted'}),200);
  assert.deepEqual(await call('getIssue',{issueKey:target.key},false),await call('getIssue',{issueKey:'VAULT-98765'},false));
  const visible=await call<{items:{key:string}[]}>('searchIssuesUsingTql',{tql:''});
  assert.deepEqual(visible.items.map(issue=>issue.key),[issueKey]);
  for(const name of ['getIssueLinks','listIssueChangelogs']){
    const data=JSON.stringify(await call(name,{issueKey}));
    assert.ok(!data.includes(target.key) && !data.includes(target.id));
  }
  await call('createIssueLink',{issueKey,type:'relates',targetKey:target.key},false);
  await call('addCommentToIssue',{issueKey:target.key,body:'Проверить оплату'},false);
  await response(await f.request(f.admin,path,'PUT',{classification:'internal'}),200);
  assert.equal((await call<{key:string}>('getIssue',{issueKey:target.key})).key,target.key);
});

test('MCP uploads survive commit and delete through the same attachment permission as REST',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const call=await issueToolClient(f,f.member);
  const view=await issueToolClient(f,f.viewer);
  const {key:issueKey}=await call<{key:string}>('createIssue',{projectId:f.main.id,title:'Акт приёмки'});
  const body='Приняли по накладной № 921\n'.repeat(2500);
  const file={issueKey,filename:'Накладная.txt',contentBase64:Buffer.from(body).toString('base64')};
  await view('uploadAttachmentToIssue',file,false);
  await call('uploadAttachmentToIssue',file);
  const {items}=await view<{items:{id:string;name:string}[]}>('getIssueAttachments',{issueKey});
  assert.deepEqual(items.map(x=>x.name),[file.filename]);
  const attachmentId=items[0]!.id;
  const download='/issues/'+issueKey+'/attachments/'+attachmentId;
  assert.equal(await (await f.request(f.viewer,download)).text(),body);
  const first=await view<{contentBase64:string;nextOffset:number}>('downloadIssueAttachment',{issueKey,attachmentId,limit:6144});
  assert.equal(first.nextOffset,6144);
  assert.deepEqual(Buffer.from(first.contentBase64,'base64'),Buffer.from(body).subarray(0,6144));
  const lastOffset=Buffer.byteLength(body)-5;
  const last=await view<{contentBase64:string;nextOffset:null}>('downloadIssueAttachment',{issueKey,attachmentId,offset:lastOffset});
  assert.equal(last.nextOffset,null);
  assert.deepEqual(Buffer.from(last.contentBase64,'base64'),Buffer.from(body).subarray(lastOffset));
  const policy=await response<{version:number}>(await f.request(f.admin,'/admin/policies'),200);
  const rule={name:'Копирование файлов',blocks:['attachments'],projectIds:[f.main.id],classifications:[],exceptProjectIds:[]};
  await response(await f.request(f.admin,'/admin/policies','PUT',{...policy,dataRules:[rule]}),200);
  await view('downloadIssueAttachment',{issueKey,attachmentId,offset:6144},false);
  const settings=await response<{groups:string[]}>(await f.request(f.admin,'/admin/mcp'),200);
  await response(await f.request(f.admin,'/admin/mcp','PUT',{...settings,groups:[...settings.groups,'delete']}),200);
  await view('deleteIssueAttachment',{issueKey,attachmentId},false);
  await call('deleteIssueAttachment',{issueKey,attachmentId});
  assert.equal((await f.request(f.viewer,download)).status,404);
});

test('MCP previews a hierarchy conversion before committing it through the issue service',async t=>{
  const f=await issueFixture(t);
  const call=await issueToolClient(f,f.member);
  const options=await response<{types:{id:string;subtask:boolean}[]}>(await f.request(f.member,f.options),200);
  const subtask=options.types.find(type=>type.subtask)!;
  const before=await call<{key:string;id:string;typeId:string}>('createIssue',{projectId:f.main.id,title:'Отправить накладную'});
  const parent=await call<{key:string;id:string}>('createIssue',{projectId:f.main.id,title:'Оформление партии'});
  const args={issueKey:before.key,typeId:subtask.id,parentId:parent.id};
  assert.equal((await call<{applied:boolean}>('convertIssueHierarchy',args)).applied,false);
  assert.equal((await call<{typeId:string}>('getIssue',{issueKey:before.id})).typeId,before.typeId);
  assert.equal((await call<{applied:boolean}>('convertIssueHierarchy',{...args,commit:true})).applied,true);
  assert.equal((await call<{id:string}>('getIssueParent',{issueKey:before.key})).id,parent.id);
  assert.equal((await call<{items:unknown[]}>('getIssueChildren',{issueKey:parent.key,subtasksOnly:true})).items.length,1);
  await call('convertIssueHierarchy',{...args,parentId:before.id},false);
  const search=await call<{items:{id:string}[]}>('searchIssuesUsingTql',{tql:'project = SHIP ORDER BY key'});
  assert.deepEqual(new Set(search.items.map(issue=>issue.id)),new Set([before.id,parent.id]));
});
