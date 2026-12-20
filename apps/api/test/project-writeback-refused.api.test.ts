import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {fingerprint} from '../src/modules/peer-sync/field-merge';
import {markdownToDocument,peerFixedSiteBases,type DocInline,type ProjectSyncMapping,type RichDocument} from '@taskcup/shared';
import type {SourceDescription,SourceIssue} from '../src/modules/peer-sync/project-source';
import {writeRefused} from '../src/modules/peer-sync/providers/writeback-text';
import {sourceDescriptions} from './fixtures/source-description-forms';
import {connectSource,writingSources} from './fixtures/project-source-writers';
import {passFixture} from './fixtures/project-sync-pass';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {response} from './issues-fixture';

// A link to another issue keeps its address only within the workspace the site names.
const siteAddresses:Partial<Record<string,string>>={...peerFixedSiteBases,linear:'https://linear.app/acme'};
type Available=Extract<SourceIssue,{availability:'available'}>;

const providers=Object.keys(writingSources) as (keyof typeof writingSources)[];

async function refusing(t:TestContext,provider:keyof typeof writingSources,refused:'title'|'description',cause:string) {
  withWebhookEnv(t);
  const served=await writingSources[provider](t),{project}=served;
  const state={reads:0,edits:{} as Partial<Available>,refuses:true,text:undefined as string|undefined,sent:[] as string[],descriptions:[] as SourceDescription[],target:undefined as Available|undefined};
  const {markup,read,write}=sourceDescriptions[provider];
  const described=({merge}:Available,text:string)=>({description:read(text),...merge&&{merge:{...merge,source:{markup,text}}}});
  const edited=(issue:SourceIssue)=>issue.availability==='available' && issue.id===state.target?.id?
    {...issue,...state.edits,...state.text!==undefined&&described(issue,state.text)}:issue;
  const f=await passFixture(t,async local=>{
    const source=await connectSource(local,provider,served);
    const page=async(read:typeof source.issues,...input:Parameters<typeof source.issues>)=>{
      const result=await read.call(source,...input);
      return {...result,items:result.items.map(edited)};
    };
    return {...source,issues:(...input)=>page(source.issues,...input),
      async changes(...input) {
        const result=await page(source.changes,...input),{target}=state;
        // The source reports an edited issue in its list of changes.
        return target && !result.next && !result.items.some(item=>item.id===target.id)?{...result,items:[...result.items,edited(target)]}:result;
      },
      readIssue:async(...input)=>{state.reads++;return edited(await source.readIssue!(...input));},
      checkWriteAccess:async()=>{},
      async writeBack(_project,_issue,patch) {
        if (patch[refused]!==undefined && state.refuses) throw writeRefused(cause);
        if (patch.title!==undefined) {
          state.sent.push(patch.title);
          state.edits={...state.edits,title:patch.title,updated:new Date().toISOString()};
        }
        if (patch.description) {
          state.descriptions.push(patch.description);
          state.text=write(patch.description);
          state.edits={...state.edits,updated:new Date().toISOString()};
        }
      }};
  },{provider,name:'Company tracker',baseUrl:siteAddresses[provider]??'https://tracker.example',remoteProject:project.id,
    credential:served.credential});
  await f.start(undefined,{confirmUnrestricted:true});
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  const {rows:[row]}=await f.db.pool.query<{issue:string;remote:string;key:string;remoteKey:string;mapping:ProjectSyncMapping}>(`
    SELECT i.id AS issue,b.remote_id AS remote,p.key||'-'||i.number AS key,b.remote_key AS "remoteKey",pass.mapping FROM peer_project_passes pass
    JOIN peer_sync_bindings b ON b.site_id=pass.site_id JOIN issues i ON i.id=b.issue_id JOIN projects p ON p.id=i.project_id
    WHERE pass.source_site_id=$1 AND i.parent_id IS NULL AND b.state='synced' ORDER BY i.number LIMIT 1`,[f.site.id]);
  const {issue,remote,key,remoteKey,mapping}=row!;
  await f.db.pool.query(`UPDATE peer_project_passes SET mapping=jsonb_set(mapping,'{people}',mapping->'people'||jsonb_build_object('courier-7',$2::text))
    WHERE source_site_id=$1`,[f.site.id,f.admin.id]);
  const source=await f.connect();
  const context={projectKey:project.key,environment:await source.environment?.(project)};
  state.target=await source.readIssue!(project,{id:remote,key:remoteKey},context) as Available;
  const local=async()=>(await f.db.pool.query<{title:string;status:string;assignee:string|null;labels:string[]}>(`SELECT i.title,s.name AS status,
    i.assignee_id AS assignee,i.labels FROM issues i JOIN issue_statuses s ON s.id=i.status_id WHERE i.id=$1`,[issue])).rows[0]!;
  const reports=async()=>(await f.db.pool.query<{reason:string;warnings:string[]|null}>(`SELECT reason,warning_codes AS warnings FROM peer_project_reports
    WHERE remote_id=$1 AND reason IN ('conflict','writeback-failed') ORDER BY reason`,[remote])).rows;
  const deliver=async(edits:Partial<Available>)=>{
    state.edits={...state.edits,...edits,updated:new Date().toISOString()};
    await f.wake();
    await f.idle();
  };
  const path='/issues/'+key,edit=async(body:object)=>response(await f.request(f.admin,path,'PATCH',body),200);
  const reported=()=>until(async()=>(await reports()).length||undefined,'the refusal was not reported',20_000);
  return {...f,state,mapping,context,path,local,reports,deliver,edit,reported};
}

for (const provider of providers) test(provider+
  ': a title the source refuses stays as Taskcup has it, while the status, the assignee and the rest keep following the source',async t=>{
  const f=await refusing(t,provider,'title','title:rejected'),{state,mapping,context,local,reports,deliver,edit}=f;
  const before=await local();

  await edit({title:'Название из Taskcup'});
  await f.reported();
  await f.idle();
  const status=context.environment!.statuses!.find(value=>mapping.statuses[value.id] && mapping.statuses[value.id]!==before.status)!;
  await deliver({status:{id:status.id,name:status.name},assignee:{id:'courier-7',name:'Night courier',active:true},labels:['night-shift']});
  assert.deepEqual(await local(),{title:'Название из Taskcup',status:mapping.statuses[status.id],assignee:f.admin.id,labels:['night-shift']});
  assert.deepEqual(await reports(),[{reason:'writeback-failed',warnings:['title:rejected']}]);

  await deliver({title:'Название из источника',labels:[]});
  assert.deepEqual([(await local()).title,(await local()).labels],['Название из Taskcup',[]],'the source title does not replace the refused edit');
  assert.deepEqual(await reports(),[{reason:'conflict',warnings:['title']},{reason:'writeback-failed',warnings:['title:rejected']}]);
  await deliver({assignee:null});
  assert.deepEqual([(await local()).title,(await local()).assignee],['Название из Taskcup',null]);
  assert.equal((await reports())[0]?.reason,'conflict','the line stays while the titles differ');

  state.refuses=false;
  const reads=state.reads;
  await edit({title:'Уточнённое название'});
  await until(()=>state.reads>reads||undefined,'the revision was not checked',20_000);
  await f.idle();
  assert.deepEqual([state.sent,(await local()).title,(await reports())[0]?.reason],[[],'Уточнённое название','conflict']);
  await deliver({title:'Уточнённое название'});
  assert.deepEqual([state.sent,await reports()],[[],[]]);
  await edit({title:'Согласованное название'});
  await until(async()=>state.sent.includes('Согласованное название')||undefined,'the next edit was not sent',20_000);
  await f.idle();
  assert.deepEqual([state.sent,(await local()).title,await reports()],[['Согласованное название'],'Согласованное название',[]]);
});

// Such as a picture the source cannot hold: the edit meets changes of other fields that Taskcup has not read yet.
for (const provider of providers) test(provider+': a refused description lets in the title and the labels the source changed before and after it',async t=>{
  const f=await refusing(t,provider,'description','description:unmapped-file'),{state,local,reports,deliver,edit}=f;
  const description=async()=>(await response<{description:string}>(await f.request(f.admin,f.path),200)).description;
  const {descriptionVersion}=await response<{descriptionVersion:number}>(await f.request(f.admin,f.path),200);
  state.edits={title:'Название из источника',labels:['remote-only'],updated:new Date().toISOString()};
  await edit({description:'Описание из Taskcup',descriptionVersion});
  await f.reported();
  await f.idle();
  assert.deepEqual([(await local()).title,(await local()).labels,await description()],['Название из источника',['remote-only'],'Описание из Taskcup']);
  await deliver({title:'Ещё одно название',labels:[]});
  assert.deepEqual([(await local()).title,(await local()).labels,await description()],['Ещё одно название',[],'Описание из Taskcup']);
  assert.deepEqual(await reports(),[{reason:'writeback-failed',warnings:['description:unmapped-file']}]);
});

test('a refused title stays in Taskcup once writing is turned off, while the other fields keep following the source',async t=>{
  const f=await refusing(t,'github','title','title:rejected');
  await f.edit({title:'Название из Taskcup'});
  await f.reported();
  await f.idle();
  await f.control('disable-writeback');
  await f.deliver({title:'Название из источника',labels:['night-shift']});
  assert.deepEqual([(await f.local()).title,(await f.local()).labels],['Название из Taskcup',['night-shift']]);
  assert.ok(!(await f.reports()).some(row=>row.reason==='conflict'));
});

test('an issue version 1.3.0 left protected by a refused title is compared once and follows the source again',async t=>{
  const f=await refusing(t,'github','title','title:rejected');
  await f.edit({title:'Название из Taskcup'});
  await f.reported();
  await f.idle();
  await f.db.pool.query("UPDATE peer_sync_bindings SET baseline=baseline-'held'-'guarded' WHERE state='field-conflict'");
  await f.db.pool.query(`UPDATE peer_project_issue_versions v SET local_hash='an earlier version' FROM peer_sync_bindings b
    WHERE b.id=v.binding_id AND b.state='field-conflict'`);
  await f.deliver({assignee:{id:'courier-7',name:'Night courier',active:true}});
  assert.deepEqual([(await f.local()).title,(await f.local()).assignee],['Название из Taskcup',f.admin.id]);
  assert.equal((await f.reports())[0]?.reason,'writeback-failed');
});

for (const provider of providers) test(provider+': a legacy refusal preserves both titles when the source changed',async t=>{
  const f=await refusing(t,provider,'title','title:rejected');
  await f.control('pause');
  await f.edit({title:'Pending dispatch'});
  await f.db.pool.query(`UPDATE peer_sync_bindings SET baseline=jsonb_set(baseline,'{mappings}','{}'),
    state='field-conflict',sync_ready_at='infinity' WHERE remote_id=$1`,[f.state.target!.id]);
  f.state.refuses=false;
  f.state.edits={title:'Dispatch cancelled',labels:['hold']};
  await f.control('resume');
  await f.idle();
  assert.deepEqual([f.state.sent,(await f.local()).title,(await f.local()).labels,await f.reports()],
    [[],'Pending dispatch',['hold'],[{reason:'conflict',warnings:['title']}]]);
});

test('returning to the original source title does not resolve a dispute',async t=>{
  const f=await refusing(t,'github','title','title:rejected');
  const original=(await f.local()).title;
  await f.edit({title:'Dispatch on hold'});
  await f.reported();
  await f.idle();
  f.state.refuses=false;
  await f.deliver({title:'Dispatch in progress'});
  assert.equal((await f.reports())[0]?.reason,'conflict');
  await f.deliver({title:original});
  await f.deliver({labels:['awaiting-review']});
  assert.deepEqual([f.state.sent,(await f.local()).title,(await f.reports())[0]?.reason],[[],'Dispatch on hold','conflict']);
});

for (const provider of providers) for (const stale of [false,true])
  test(provider+': '+(stale?'divergent':'trusted')+' legacy title basis after upgrade',async t=>{
    const f=await refusing(t,provider,'title','title:rejected');
    await f.control('pause');
    await f.edit({title:'Dispatch on hold'});
    // A second refusal in 1.3.0 refreshed the remote side alone after a rename and a label change.
    const renamed='Dispatch cancelled';
    await f.db.pool.query(`UPDATE peer_sync_bindings SET state='field-conflict',sync_ready_at='infinity',
      baseline=jsonb_set(baseline,'{mappings}','{}') || CASE WHEN $2 THEN
        jsonb_build_object('remote',(baseline->'remote')||jsonb_build_object('title',$3::text)) ELSE '{}'::jsonb END
      WHERE remote_id=$1`,[f.state.target!.id,stale,fingerprint(renamed)]);
    f.state.refuses=false;
    f.state.edits={labels:['hold'],...stale&&{title:renamed}};
    await f.control('resume');
    await f.idle();
    await f.deliver({labels:['night']});
    assert.deepEqual([f.state.sent,f.state.edits.title,(await f.local()).title,(await f.local()).labels,await f.reports()],
      [stale?[]:['Dispatch on hold'],stale?renamed:'Dispatch on hold','Dispatch on hold',['night'],stale?[{reason:'conflict',warnings:['title']}]:[]]);
  });

// Each source keeps a description in markup of its own, so the same text never has the same characters on both sides.
for (const provider of providers) for (const side of ['Taskcup','the source'] as const)
  test(provider+': a disputed description is settled once '+side+' shows the same text, and its formatting is left alone',async t=>{
    const f=await refusing(t,provider,'description','description:rejected'),{state,local,reports,deliver,edit}=f;
    const {typed,read,write}=sourceDescriptions[provider];
    const stored=()=>f.request(f.admin,f.path).then(res=>response<{description:string;descriptionVersion:number}>(res,200));
    const describe=async(description:string|RichDocument)=>edit({description,descriptionVersion:(await stored()).descriptionVersion});
    const checked=async(change:()=>Promise<unknown>)=>{
      const reads=state.reads;
      await change();
      await until(()=>state.reads>reads||undefined,'the edit was not compared with the source',20_000);
      await f.idle();
    };
    await describe('Проверить пломбы');
    await f.reported();
    await f.idle();
    state.text=typed;
    await deliver({});
    assert.ok((await reports()).some(row=>row.reason==='conflict' && row.warnings?.includes('description')));
    state.refuses=false;

    if (side==='Taskcup') {
      const {document,text}=read(typed);
      await checked(()=>describe(document??text));
    } else {
      const person=(...content:DocInline[]):RichDocument=>{
        const document=markdownToDocument('## Отгрузка order_12.pdf\n\nПозвонить водителю\n\n- первый\n- второй');
        return {...document,content:[...document.content,{type:'paragraph',content:[{type:'text',text:'Ответственный '},...content]}]};
      };
      await checked(()=>describe(person({type:'mention',attrs:{id:f.admin.id}})));
      const {rows:[{name}]}=await f.db.pool.query('SELECT name FROM users WHERE id=$1',[f.admin.id]);
      state.text=write({document:person({type:'text',text:name}),files:new Map()});
      await deliver({});
    }
    const agreed=(await stored()).description;
    assert.deepEqual([await reports(),state.descriptions],[[],[]]);

    await checked(()=>edit({title:'Отгрузка готова'}));
    await deliver({labels:['night-shift']});
    assert.deepEqual([state.sent,state.descriptions,(await stored()).description,(await local()).labels],[['Отгрузка готова'],[],agreed,['night-shift']]);

    await checked(()=>describe('Пломбы проверены'));
    assert.deepEqual([state.descriptions.length,await reports()],[1,[]],'the next edit of the description is sent');
  });
