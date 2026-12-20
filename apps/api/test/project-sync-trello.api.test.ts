import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {documentToText,type ProjectSyncPreview,type ProjectSyncStatus,type RichDocument} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {apiKey,board,boardKey,comment,fieldDefinitions,fieldIds,fieldItem,fileBytes,filledFields,lists,member,token,trelloFixture,upload,writePermissions,zoneIds} from './fixtures/project-source-trello';

const docs='https://developer.atlassian.com/cloud/trello/';
const selection={remoteProject:board.id};

async function setup(t:TestContext) {
  withWebhookEnv(t);
  const fixture=await trelloFixture(t);
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const sites='/projects/'+f.main.id+'/peer-sites';
  const site=await response<{id:string}>(await f.request(f.admin,sites,'POST',{provider:'trello',name:'Trello',baseUrl:'https://api.trello.com'}),201);
  // The site keeps the public API host; the test reroutes it to the local fixture after validation.
  await f.db.pool.query('UPDATE peer_sites SET base_url=$2 WHERE id=$1',[site.id,fixture.origin]);
  const path=sites+'/'+site.id;
  const settings={enabled:false,version:0,syncComments:false,syncAttachments:false,statuses:[],actorId:null};
  return {...fixture,f,site,path,settings,action:path+'/project-sync'};
}

async function configured(t:TestContext) {
  const context=await setup(t);
  await response(await context.f.request(context.f.admin,context.path+'/sync','PUT',{...context.settings,credential:{kind:'token',token,apiKey}}),200);
  return context;
}

async function settled(f:Awaited<ReturnType<typeof issueFixture>>,siteId:string,description:string) {
  return until(async()=>{
    const {rows:[row]}=await f.db.pool.query<{site:string;project:string;state:string;problem:string|null}>(`SELECT p.site_id AS site,s.project_id AS project,
      p.state,p.last_problem AS problem FROM peer_project_passes p JOIN peer_sites s ON s.id=p.site_id
      WHERE p.source_site_id=$1 AND p.phase='changes' AND p.lease IS NULL AND p.ready_at>clock_timestamp()
        AND NOT EXISTS(SELECT FROM peer_project_detail_pages d WHERE d.site_id=p.site_id)`,[siteId]);
    assert.notEqual(row?.state,'failed',row?.problem??'');
    return row;
  },description,30_000);
}

async function issues(f:Awaited<ReturnType<typeof issueFixture>>,projectId:string) {
  return (await f.db.pool.query<{number:number;title:string;status:string;labels:string[];due:string|null;assignee:string|null;
    parent:string|null;level:string;doc:RichDocument;comments:RichDocument[]}>(`
    SELECT i.number,i.title,s.name AS status,i.labels,i.due_date::text AS due,i.assignee_id AS assignee,i.parent_id AS parent,c.level,
      i.description_doc AS doc,coalesce((SELECT jsonb_agg(m.body_doc ORDER BY m.created_at) FROM issue_comments m WHERE m.issue_id=i.id),'[]') AS comments
    FROM issues i JOIN issue_statuses s ON s.id=i.status_id JOIN issue_types t ON t.id=i.type_id JOIN issue_type_catalogue c ON c.id=t.catalogue_id
    WHERE i.project_id=$1 ORDER BY i.number`,[projectId])).rows.map(row=>({...row,comments:row.comments.map(doc=>documentToText(doc))}));
}

async function transfer(t:TestContext,prepare:(state:Awaited<ReturnType<typeof trelloFixture>>['state'])=>void=()=>{}) {
  const context=await configured(t);
  prepare(context.state);
  const {f,action}=context;
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,action+'/preview','POST',selection),200);
  const done=preview.options.statuses.find(s=>s.id===lists[2]!.id)!;
  const doneTarget=done.suggested??preview.targets.statuses.at(-1)!.id;
  const mapping={statuses:{[lists[2]!.id]:doneTarget,archived:doneTarget},types:{},priorities:{},people:{[member.id]:f.admin.id}};
  const started=await response<ProjectSyncStatus>(await f.request(f.admin,action+'/start','POST',{...selection,confirmUnrestricted:true,mapping}),200);
  const pass=await settled(f,context.site.id,'the board did not finish importing');
  return {...context,preview,pass,projectId:started.pass!.projectId,doneTarget};
}

test(docs+'rest/api-group-boards/ previews a board with lists, people and counts before the transfer',async t=>{
  const {f,action}=await configured(t);
  const projects=await response<{items:{id:string;key:string}[]}>(await f.request(f.admin,action+'/projects'),200);
  assert.deepEqual(projects.items.map(p=>[p.id,p.key]),[[board.id,boardKey]]);
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,action+'/preview','POST',selection),200);
  assert.deepEqual(preview.project,{id:board.id,key:boardKey,name:board.name});
  assert.deepEqual(preview.counts,{issues:4,comments:1,attachments:1,worklogs:0,people:1});
  assert.deepEqual(preview.options.statuses.map(s=>s.name),['To Do','Doing','Done','Archived']);
  assert.deepEqual(preview.options.types.map(type=>type.name),['Card']);
  assert.deepEqual(preview.options.people.map(p=>[p.id,p.name]),[[member.id,member.fullName]]);
  assert.equal(preview.createClassifications,true);
  assert.deepEqual(preview.problems,[]);
});

test(docs+'rest/api-group-cards/ transfers cards with lists, archive, checklists, comments, labels, dates, people and files',async t=>{
  const {f,projectId,doneTarget,state}=await transfer(t);
  const rows=await issues(f,projectId);
  assert.deepEqual(rows.map(r=>[r.number,r.title,r.parent,r.level]),[[1,'Пересчитать запас',null,'standard'],[2,'Поставка 2',null,'standard'],
    [3,'Поставка 3',null,'standard'],[4,'Поставка 4',null,'standard']],'Trello cards have one hierarchy level');
  const [first,second,third,fourth]=rows;
  assert.equal(third!.status,doneTarget);
  assert.equal(fourth!.status,doneTarget,'the archived card takes the status chosen for archived cards');
  assert.notEqual(second!.status,first!.status);
  assert.deepEqual(first!.labels.sort(),['red','stock']);
  assert.equal(first!.due,'2025-02-01');
  assert.equal(first!.assignee,f.admin.id,'the mapped Trello member is the assignee');
  assert.equal(JSON.stringify(first!.doc).includes('"taskList"'),true);
  assert.deepEqual(first!.comments,['Паллеты посчитаны']);
  const {rows:[file]}=await f.db.pool.query<{local:string}>(`SELECT r.local_id AS local FROM peer_sync_items r JOIN peer_sync_bindings b ON b.id=r.binding_id
    WHERE r.kind='attachment' AND r.remote_id=$1`,[upload.id]);
  assert.ok(file,'the uploaded file is imported');
  const bytes=await f.request(f.admin,'/issues/'+boardKey+'-1/attachments/'+file.local);
  assert.equal(await bytes.text(),fileBytes);
  assert.equal(state.downloads,1);
  const {rows:links}=await f.db.pool.query('SELECT FROM peer_sync_items WHERE kind=$1 AND remote_id=$2',['attachment','5f1a2b3c4d5e6f7a8b9c4002']);
  assert.equal(links.length,0,'a link attachment stays a link in the description');
});

test(docs+'rest/api-group-boards/ keeps imported cards up to date by rescanning the board',async t=>{
  const {f,projectId,doneTarget,state,touch,site}=await transfer(t);
  const [first,second,third]=state.cards;
  touch(first!.id,{name:'Пересчитать запас и тару'},'2025-02-02T08:00:00.000Z');
  state.comments.set(second!.id,[comment(second!,'3002','Готово к отгрузке','2025-02-02T08:05:00.000Z')]);
  touch(second!.id,{badges:{...second!.badges,comments:1}},'2025-02-02T08:05:00.000Z');
  touch(third!.id,{closed:true},'2025-02-02T08:10:00.000Z');
  await f.db.pool.query('UPDATE peer_project_passes SET ready_at=clock_timestamp() WHERE source_site_id=$1',[site.id]);
  const rows=await until(async()=>{
    const current=await issues(f,projectId);
    return current[0]?.title==='Пересчитать запас и тару' && current[1]?.comments.length===1?current:undefined;
  },'the next board scan did not bring the changes',30_000);
  assert.deepEqual(rows[1]!.comments,['Готово к отгрузке']);
  assert.equal(rows[2]!.status,doneTarget);
  state.cards.splice(3,1);
  await until(async()=>{
    await f.db.pool.query('UPDATE peer_project_passes SET ready_at=clock_timestamp() WHERE source_site_id=$1 AND lease IS NULL',[site.id]);
    const {rows:[pair]}=await f.db.pool.query<{state:string}>(`SELECT b.state FROM peer_sync_bindings b JOIN peer_project_passes p ON p.site_id=b.site_id
      WHERE p.source_site_id=$1 AND b.remote_key=$2`,[site.id,boardKey+'-4']);
    return pair?.state==='remote-unavailable'||undefined;
  },'a deleted card was not confirmed missing',30_000);
});

test(docs+'guides/rest-api/getting-started-with-custom-fields/ transfers custom fields and their later changes',async t=>{
  const {f,projectId,preview,state,touch,site}=await transfer(t,state=>{
    state.customFields=fieldDefinitions();
    state.cards[0]!.customFieldItems=filledFields(state.cards[0]!);
  });
  assert.equal(preview.counts.fields,5);
  assert.deepEqual(preview.fields?.map(field=>[field.name,field.used,field.action]).sort(),
    [['Вес, кг',1,'create'],['Забор груза',1,'create'],['Зона',1,'create'],['Перевозчик',1,'create'],['Хрупкое',1,'create']]);
  const read=async()=>Object.fromEntries((await f.db.pool.query<{name:string;kind:string;value:unknown}>(`SELECT d.name,d.kind,
      CASE WHEN jsonb_array_length(d.options)>0 THEN (SELECT jsonb_agg(o->>'name') FROM jsonb_array_elements(d.options) o
        WHERE v.value=o->'id' OR v.value @> jsonb_build_array(o->'id')) ELSE v.value END AS value
    FROM customfield_values v JOIN customfield_definitions d ON d.id=v.field_id JOIN issues i ON i.id=v.issue_id
    WHERE i.project_id=$1`,[projectId])).rows
    .map(row=>[row.name,[row.kind,row.kind==='textarea'?documentToText(row.value as RichDocument):row.value]]));
  assert.deepEqual(await read(),{'Перевозчик':['textarea','Северный путь'],'Вес, кг':['number',42.5],
    'Забор груза':['datetime','2025-01-30T16:00:00.000Z'],'Хрупкое':['checkboxes',['Хрупкое']],'Зона':['select',['Холодная']]});
  const first=state.cards[0]!;
  state.customFields.find(field=>field.id===fieldIds.zone)!.options![1]!.value.text='Сухая и тёплая';
  touch(first.id,{customFieldItems:[fieldItem(first,'c002',fieldIds.weight,{value:{number:'40'}}),fieldItem(first,'c005',fieldIds.zone,{idValue:zoneIds.dry})]},
    '2025-02-02T08:00:00.000Z');
  await f.db.pool.query('UPDATE peer_project_passes SET ready_at=clock_timestamp() WHERE source_site_id=$1',[site.id]);
  const changed=await until(async()=>{
    const values=await read();
    return values['Вес, кг']?.[1]===40?values:undefined;
  },'the next board scan did not bring the new field values',30_000);
  assert.deepEqual(changed,{'Вес, кг':['number',40],'Зона':['select',['Сухая и тёплая']]},'values cleared in Trello are cleared here');
  assert.deepEqual((await f.db.pool.query("SELECT reason FROM peer_project_reports WHERE reason IN ('unmapped','unread-field','unsupported-field')")).rows,[]);
});

test(docs+'guides/rest-api/getting-started-with-custom-fields/ brings fields of a board transferred without them and keeps them while the Power-Up is off',async t=>{
  const {f,projectId,state,site}=await transfer(t);
  const weight=async()=>(await f.db.pool.query<{value:unknown}>(`SELECT v.value FROM customfield_values v JOIN customfield_definitions d ON d.id=v.field_id
    JOIN issues i ON i.id=v.issue_id WHERE i.project_id=$1 AND d.name='Вес, кг'`,[projectId])).rows.map(row=>row.value);
  const scan=()=>f.db.pool.query('UPDATE peer_project_passes SET ready_at=clock_timestamp() WHERE source_site_id=$1',[site.id]);
  assert.deepEqual(await weight(),[]);
  state.customFields=fieldDefinitions();
  state.cards[0]!.customFieldItems=filledFields(state.cards[0]!);
  await scan();
  await until(async()=>(await weight())[0]===42.5||undefined,'fields of cards that did not change were not brought',30_000);
  state.customFields=[];
  const lists=state.requests.length;
  await scan();
  await until(async()=>state.requests.slice(lists).some(request=>JSON.stringify(request).includes('/cards'))||undefined,'the board was not read again',30_000);
  await until(async()=>(await f.db.pool.query("SELECT FROM peer_project_passes WHERE source_site_id=$1 AND phase='changes' AND lease IS NULL",[site.id])).rowCount||undefined,
    'the scan did not finish',30_000);
  assert.deepEqual(await weight(),[42.5]);
});

async function weighedCard(t:TestContext) {
  const transferred=await transfer(t,state=>{
    state.customFields=fieldDefinitions();
    state.cards[0]!.customFieldItems=filledFields(state.cards[0]!);
  });
  const {f,projectId,state,site}=transferred;
  const weight=async()=>(await f.db.pool.query<{value:unknown}>(`SELECT v.value FROM customfield_values v JOIN customfield_definitions d ON d.id=v.field_id
    JOIN issues i ON i.id=v.issue_id WHERE i.project_id=$1 AND d.name='Вес, кг'`,[projectId])).rows.map(row=>row.value);
  const rescan=async()=>{
    const before=state.requests.length;
    await f.db.pool.query('UPDATE peer_project_passes SET ready_at=clock_timestamp() WHERE source_site_id=$1',[site.id]);
    await until(async()=>state.requests.slice(before).some(request=>request.pathname.endsWith('/cards'))||undefined,'the board was not read again',30_000);
    await settled(f,site.id,'the rescan did not settle');
  };
  const reports=async()=>(await f.db.pool.query<{id:string;reason:string;names:string[]|null}>(`SELECT remote_id AS id,reason,lost_values AS names
    FROM peer_project_reports WHERE reason IN ('unmapped','unread-field','unlisted-field','kept-field','invalid-record') ORDER BY remote_id`)).rows;
  assert.deepEqual([await weight(),await reports()],[[42.5],[]]);
  return {...transferred,weight,rescan,reports};
}

test(docs+'guides/rest-api/getting-started-with-custom-fields/ a card that comes without its field items keeps the values and is named in the report',async t=>{
  const {state,weight,rescan,reports}=await weighedCard(t);
  const items=state.cards[0]!.customFieldItems;
  Reflect.deleteProperty(state.cards[0]!,'customFieldItems');
  await rescan();
  assert.deepEqual(await weight(),[42.5]);
  assert.deepEqual((await reports()).map(row=>[row.id,row.reason,row.names?.sort()]),
    [[state.cards[0]!.id,'unread-field',state.customFields.map(field=>field.name).sort()]]);
  state.cards[0]!.customFieldItems=items.filter(item=>item.idCustomField!==fieldIds.weight);
  await rescan();
  assert.deepEqual([await weight(),await reports()],[[],[]],'an empty field of a complete answer is cleared');
});

test(docs+'guides/rest-api/getting-started-with-custom-fields/ a value that cannot be read leaves the one transferred before it',async t=>{
  const {state,weight,rescan,reports}=await weighedCard(t);
  const card=state.cards[0]!;
  card.customFieldItems=card.customFieldItems.map(item=>item.idCustomField===fieldIds.weight?{...item,value:{number:'сорок'}}:item);
  await rescan();
  assert.deepEqual([await weight(),await reports()],[[42.5],[{id:card.id,reason:'unread-field',names:[state.customFields.find(field=>field.id===fieldIds.weight)!.name]}]]);
});

test(docs+'guides/rest-api/getting-started-with-custom-fields/ a field deleted on the board keeps its last values in Taskcup and is named in the report',async t=>{
  const {state,weight,rescan,reports}=await weighedCard(t);
  const card=state.cards[0]!,definitions=state.customFields,items=card.customFieldItems;
  state.customFields=definitions.filter(field=>field.id!==fieldIds.weight);
  card.customFieldItems=items.filter(item=>item.idCustomField!==fieldIds.weight);
  await rescan();
  assert.deepEqual([await weight(),await reports()],[[42.5],[{id:'field:'+fieldIds.weight,reason:'kept-field',names:null}]]);
  state.customFields=definitions;
  card.customFieldItems=items.map(item=>item.idCustomField===fieldIds.weight?{...item,value:{number:'40'}}:item);
  await rescan();
  assert.deepEqual([await weight(),await reports()],[[40],[]],'a field that is listed again goes on');
});

test(docs+'guides/rest-api/rate-limits/ resumes a transfer after HTTP 429',async t=>{
  const {f,action,state,site}=await configured(t);
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,action+'/preview','POST',selection),200);
  assert.equal(preview.counts.issues,4);
  state.limited=1;
  state.limitedPath=/\/cards$/u;
  await response(await f.request(f.admin,action+'/start','POST',{...selection,confirmUnrestricted:true,mapping:{statuses:{},types:{},priorities:{},people:{}}}),200);
  await until(async()=>{
    const {rows:[pass]}=await f.db.pool.query<{problem:string|null;wait:number}>(`SELECT last_problem AS problem,
      extract(epoch FROM ready_at-clock_timestamp())::float8 AS wait FROM peer_project_passes WHERE source_site_id=$1`,[site.id]);
    return pass?.problem==='retry'?pass:undefined;
  },'the worker did not record the rate limit');
  await f.db.pool.query('UPDATE peer_project_passes SET ready_at=clock_timestamp() WHERE source_site_id=$1',[site.id]);
  await settled(f,site.id,'the transfer did not resume after the rate limit window');
});

test(docs+'guides/rest-api/authorization/ needs a key and token and stops on a revoked token',async t=>{
  const {f,path,settings,action,state,site}=await setup(t);
  const sync=path+'/sync';
  assert.equal((await f.request(f.admin,sync,'PUT',{...settings,credential:{kind:'token',token}})).status,400,'the API key is required');
  assert.equal((await f.request(f.admin,sync,'PUT',{...settings,credential:{kind:'jira-oauth',clientId:'app',clientSecret:'secret'}})).status,400);
  const saved=await response<{version:number}>(await f.request(f.admin,sync,'PUT',{...settings,credential:{kind:'token',token,apiKey}}),200);
  const pairs=await f.request(f.admin,sync,'PUT',{...settings,version:saved.version,enabled:true,actorId:f.admin.id});
  assert.equal(pairs.status,409);
  assert.equal((await pairs.json()).error.code,'PEER_SYNC_PAIRS_UNSUPPORTED');
  state.revoked=true;
  const denied=await f.request(f.admin,action+'/projects');
  assert.equal((await denied.json()).error.code,'PROJECT_SOURCE_AUTHORIZATION');
  state.revoked=false;
  await response(await f.request(f.admin,action+'/start','POST',{...selection,confirmUnrestricted:true,mapping:{statuses:{},types:{},priorities:{},people:{}}}),200);
  await settled(f,site.id,'the transfer did not finish');
  state.permissions=[{idModel:'*',modelType:'board',read:true,write:false}];
  const readOnly=await f.request(f.admin,action+'/control','POST',{...selection,operation:'enable-writeback'});
  assert.equal(readOnly.status,409);
  assert.equal((await readOnly.json()).error.code,'PROJECT_WRITEBACK_PERMISSION');
  state.permissions=writePermissions;
  const writeBack=await response<ProjectSyncStatus>(await f.request(f.admin,action+'/control','POST',{...selection,operation:'enable-writeback'}),200);
  assert.equal(writeBack.pass?.direction,'both');
  state.revoked=true;
  await f.db.pool.query('UPDATE peer_project_passes SET ready_at=clock_timestamp(),next_snapshot_at=clock_timestamp() WHERE source_site_id=$1',[site.id]);
  await until(async()=>{
    const {rows:[pass]}=await f.db.pool.query<{state:string}>('SELECT state FROM peer_project_passes WHERE source_site_id=$1',[site.id]);
    return pass?.state==='authorization'||undefined;
  },'a revoked token did not stop the transfer');
});
