import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {documentReferences} from '@taskcup/shared';
import {text as readText} from 'node:stream/consumers';
import {confirmedMissing} from '../src/modules/peer-sync/project-audience';
import {readQueuedIssue} from '../src/modules/peer-sync/project-issue-reading';
import {SourceFailure,type SourceIssue,type SourceItem} from '../src/modules/peer-sync/project-source';
import {redmineProjectKey} from '../src/modules/peer-sync/providers/redmine-http';
import {connectRedmineProjectSource} from '../src/modules/peer-sync/providers/redmine-project';
import {PeerSyncStore,type SyncSite} from '../src/modules/peer-sync/sync-store';
import {issueFixture} from './issues-fixture';
import {withWebhookEnv} from './fixtures/webhooks';
import {issueRow,planner,privateNote,publicNote,redmineDocs,redmineFixture,sourceProject,upload} from './fixtures/project-source-redmine';

const start={page:null,watermark:null},context={projectKey:sourceProject.key};
const issue101={id:'101',key:'WO-101'};

async function setup(t:TestContext) {
  withWebhookEnv(t);
  const local=await issueFixture(t);
  const {base,state}=await redmineFixture(t);
  const site:SyncSite={id:randomUUID(),projectId:local.main.id,baseUrl:base,provider:'redmine',version:1,available:true,oauthPeerId:null};
  const connect=(token:string)=>connectRedmineProjectSource(local.app.get(PeerSyncStore),site,{kind:'token',token},new AbortController().signal);
  return {source:await connect('fixture-key'),state,connect};
}

test(redmineDocs+'Projects identifiers become keys that pass the default project key format',()=>{
  const keys=[['warehouse-ops','7'],['stock','8'],['inventory_management_2025','9'],['1c-sync','10'],['_legacy','11'],['a','12'],
    ['verylongidentifier','13']].map(([identifier,id])=>redmineProjectKey(identifier!,id!));
  assert.deepEqual(keys,['WO','STOCK','IM2','R1S','LEGACY','R12','VERYLONGID']);
  for (const key of keys) assert.match(key,/^[A-Z][A-Z0-9]{1,9}$/u,'the site default accepts '+key);
});

test(redmineDocs+'Issues and '+redmineDocs+'Projects read issues with hierarchy, relations and catalogues',async t=>{
  const {source,state}=await setup(t);
  assert.deepEqual((await source.projects(null)).items,[sourceProject]);
  const environment=await source.environment!(sourceProject);
  assert.deepEqual(environment.types?.map(type=>[type.id,type.name,type.level]),
    [['1','Bug','standard'],['1:subtask','↳ Bug','subtask'],['2','Feature','standard'],['2:subtask','↳ Feature','subtask']]);
  assert.deepEqual(environment.statuses,[{id:'1',name:'New',category:'todo'},{id:'2',name:'In Progress',category:'in-progress'},
    {id:'5',name:'Closed',category:'done'}]);
  assert.deepEqual(environment.versions,[{id:'9',name:'1.0',released:false,archived:false,releaseDate:'2025-02-01'}]);
  assert.deepEqual(environment.components,[{id:'3',name:'Приёмка'}]);
  assert.deepEqual(environment.fields?.find(field=>field.id==='4'),{id:'4',name:'Severity',kind:'unknown',global:true},
    'a key without administrator rights still receives the project field names');

  const page=await source.issues(sourceProject,start,{...context,environment});
  const query=state.queries[0]!;
  assert.deepEqual([query.get('project_id'),query.get('subproject_id'),query.get('status_id'),query.get('sort'),query.get('issue_id')],
    ['7','!*','*','id','>=1']);
  assert.equal(page.next,null);
  assert.equal(page.watermark,'2025-01-18T15:30:45Z','the window closes on the Redmine clock');
  const byId=new Map(page.items.map(item=>[item.id,item]));
  const root=byId.get('101');
  assert.equal(root?.availability,'available');
  if (root?.availability!=='available') return;
  assert.deepEqual([root.key,root.title,root.type,root.status,root.parent,root.dueDate],
    ['WO-101','Пересчитать запас',{id:'1',name:'Bug'},{id:'2',name:'In Progress'},null,'2025-02-01']);
  assert.deepEqual([root.comments,root.attachments,root.worklogs],[2,1,1]);
  assert.deepEqual(root.assignee,{id:'6',name:'Пётр Сборщик',active:true});
  assert.deepEqual(root.links,[{type:{id:'blocks',name:'blocks'},inward:false,other:{id:'102',key:'WO-102'}}]);
  assert.ok(root.description.document?.content.some(block=>block.type==='heading'),'Textile headings become document headings');
  assert.deepEqual(root.environment?.fixVersions,['9']);
  assert.deepEqual(root.environment?.components,['3']);
  assert.equal(root.environment?.fields?.['4'],'High');
  const child=byId.get('102'),grandchild=byId.get('103');
  assert.ok(child?.availability==='available' && grandchild?.availability==='available');
  if (child?.availability!=='available' || grandchild?.availability!=='available') return;
  assert.deepEqual([child.type,child.parent],[{id:'2:subtask',name:'↳ Feature'},issue101]);
  assert.deepEqual(child.links,[{type:{id:'blocks',name:'blocks'},inward:true,other:issue101}]);
  assert.deepEqual([grandchild.type,grandchild.parent],[{id:'1:subtask',name:'↳ Bug'},issue101],
    'a nested subtask hangs under its top-level ancestor');
  assert.deepEqual(byId.get('104'),{id:'104',key:'WO-104',availability:'restricted'});
  assert.ok(state.keys.every(key=>key==='fixture-key'));
});

test(redmineDocs+'Issues#Listing-issues catches up on issues updated after the previous window',async t=>{
  const {source,state}=await setup(t);
  const first=await source.issues(sourceProject,start,context);
  const quiet=await source.changes(sourceProject,{page:null,watermark:first.watermark},context);
  assert.equal(state.queries.at(-1)?.get('updated_on'),'>=2025-01-18T15:25:45Z','overlap the window by five minutes');
  assert.deepEqual(quiet.items,[]);
  state.updated='2025-01-18T15:29:00Z';
  const delta=await source.changes(sourceProject,{page:null,watermark:first.watermark},context);
  assert.deepEqual(delta.items.map(item=>item.id),['101']);
  state.deleted.add(101);
  const missing=await readQueuedIssue(source,sourceProject,issue101,context);
  assert.equal(missing?.availability,'unavailable');
  assert.deepEqual([...await source.cutoverIssueIds!(sourceProject)],['102','103']);
});

test(redmineDocs+'IssueRelations: every relation type becomes a link of Taskcup, and both issues report the delay between them',async t=>{
  const {source,state}=await setup(t);
  // Redmine lists a relation in both issues; a delay belongs to precedes and follows and is null elsewhere.
  const rows:[string,number|null,string,boolean][]=[['relates',null,'relates',false],['duplicates',null,'duplicates',false],['duplicated',null,'duplicates',true],
    ['blocks',null,'blocks',false],['blocked',null,'blocks',true],['precedes',3,'blocks',false],['follows',2,'blocks',true],
    ['copied_to',null,'clones',true],['copied_from',null,'clones',false]];
  const relations=rows.map(([relation_type,delay],index)=>({id:index+1,issue_id:110,issue_to_id:120+index,relation_type,delay}));
  state.extra.push(issueRow(110,{relations}),...relations.map(relation=>issueRow(relation.issue_to_id,{relations:[relation]})));
  const read=async(id:number)=>{
    const issue=await source.readIssue!(sourceProject,{id:String(id),key:'WO-'+id},context);
    return issue.availability==='available'?issue:assert.fail();
  };
  const issue=await read(110);
  assert.deepEqual(issue.links.map(link=>[link.other.id,link.type.name,link.inward]),rows.map(([,,name,inward],index)=>[String(120+index),name,inward]));
  assert.deepEqual(issue.linkProblems,[{reason:'link-delay',warnings:['precedes:WO-125:3','follows:WO-126:2']}]);
  assert.deepEqual((await read(125)).linkProblems,[{reason:'link-delay',warnings:['follows:WO-110:3']}],'the preceding issue may never be transferred');
  assert.deepEqual((await read(126)).linkProblems,[{reason:'link-delay',warnings:['precedes:WO-110:2']}]);
});

test(redmineDocs+'IssueRelations: a delay that is missing, empty or unknown loses nothing, and one pair gets one link of a type',async t=>{
  const {source,state}=await setup(t);
  const relation=(id:number,issue_to_id:number,relation_type:string,extra:object)=>({id,issue_id:110,issue_to_id,relation_type,...extra});
  state.extra.push(issueRow(110,{relations:[relation(1,111,'precedes',{delay:null}),relation(2,112,'precedes',{delay:0}),relation(3,113,'precedes',{}),
    relation(4,114,'precedes',{delay:'soon'}),relation(5,115,'precedes',{delay:-1}),relation(6,111,'blocks',{delay:null}),relation(7,116,'supersedes',{delay:null})]}));
  const issue=await source.readIssue!(sourceProject,{id:'110',key:'WO-110'},context);
  assert.ok(issue.availability==='available');
  assert.deepEqual(issue.links.map(link=>[link.other.key,link.type.name]),[['WO-111','blocks'],['WO-112','blocks'],['WO-113','blocks'],['WO-114','blocks'],
    ['WO-115','blocks'],['WO-116','supersedes']]);
  assert.deepEqual(issue.linkProblems,[{reason:'link-delay',warnings:['precedes:WO-115:-1']}]);
});

test(redmineDocs+'IssueJournals keeps private notes private and reads time entries of the issue itself',async t=>{
  const {source}=await setup(t);
  const comments=await source.details(sourceProject,issue101,'comment',null,context);
  assert.deepEqual(comments.items.map(c=>c.kind==='comment' && [c.id,c.restricted,c.author?.id??null,c.body.text.includes('Проверил')]),
    [['201',false,'5',true],['202',true,null,false]]);
  assert.equal(comments.next,null);
  assert.deepEqual([...await confirmedMissing(source,sourceProject,issue101,'comment',['201','202','999'],context)].sort(),['202','999']);
  const work=await source.details(sourceProject,issue101,'worklog',null,context);
  assert.deepEqual(work.items.map(w=>w.kind==='worklog' && [w.id,w.seconds,w.started]),[['41',5400,'2025-01-17T00:00:00.000Z']],
    'the time entry of the subtask stays with the subtask');
  assert.deepEqual(work.items.map(w=>w.kind==='worklog' && w.body.text),['Development\nПересчёт'],'the activity is named above the comment');
  assert.deepEqual([...await confirmedMissing(source,sourceProject,issue101,'worklog',['41','98230'],context)],['98230']);
  const files=await source.details(sourceProject,issue101,'attachment',null,context);
  assert.deepEqual(files.items.map(f=>f.kind==='attachment' && [f.id,f.name,f.size,f.mediaType,Boolean(f.restricted)]),
    [[String(upload.id),'waybill.txt',5,'text/plain',false]]);
  assert.equal(await readText(await source.attachment(sourceProject,issue101,'31',5)),'cargo');
  await assert.rejects(async()=>readText(await source.attachment(sourceProject,issue101,'31',4)));
});

test(redmineDocs+'Memberships and '+redmineDocs+'Users offer people with their public addresses before the transfer',async t=>{
  const {source}=await setup(t);
  const people=await source.people(sourceProject,null);
  assert.deepEqual(people.items,[{id:'5',name:'Ирина Планова',active:true,email:'irina@example.test'},
    {id:'6',name:'Пётр Сборщик',active:true},{id:'12',name:'Кладовщики',active:true}]);
  assert.equal(people.next,null);
});

test(redmineDocs+'IssueJournals turns journal details into field history',async t=>{
  const {source}=await setup(t);
  const environment=await source.environment!(sourceProject);
  const history=await source.history!(sourceProject,[issue101,{id:'104',key:'WO-104'}],null,environment);
  assert.deepEqual(history.items,[{id:'201',issueId:'101',author:{id:'5',name:'Ирина Планова',active:true},created:'2025-01-17T11:24:31.000Z',
    changes:[{field:'status',from:'New',to:'In Progress',fromId:'1',toId:'2'},{field:'4',from:null,to:'High'}]}]);
  assert.deepEqual(history.restrictedIssues,['104']);
  assert.ok(history.visibleFields?.['101']?.includes('status'));
  assert.equal(history.next,null);
});

test('https://www.redmine.org/projects/redmine/wiki/Rest_api reports retries, revoked keys and missing access',async t=>{
  const {source,state,connect}=await setup(t);
  for (const [status,reason] of [[429,'retry'],[503,'retry'],[401,'authorization']] as const) {
    state.status=status;
    await assert.rejects(source.issues(sourceProject,start,context),e=>e instanceof SourceFailure && e.reason===reason &&
      (reason!=='retry' || e.retryAfterMs===17_000));
  }
  state.retryAfter=new Date(Date.parse('Sat, 18 Jan 2025 15:31:15 GMT')).toUTCString();
  state.status=429;
  await assert.rejects(source.issues(sourceProject,start,context),e=>e instanceof SourceFailure && e.reason==='retry' && e.retryAfterMs===30_000);
  state.status=403;
  await assert.rejects(source.projects(null),e=>e instanceof SourceFailure && e.reason==='authorization',
    'a disabled REST API or a key without access stops the whole site');
  await assert.rejects(source.issues(sourceProject,start,context),e=>e instanceof SourceFailure && e.reason==='unavailable');
  state.status=200;
  assert.equal((await source.issues(sourceProject,start,context)).items.length,4);
  const revoked=await connect('revoked-key');
  await assert.rejects(revoked.projects(null),e=>e instanceof SourceFailure && e.reason==='authorization');
});

function shown(issue:SourceIssue|undefined) {
  if (issue?.availability!=='available') throw Error('expected an available issue');
  return issue;
}

test(redmineDocs+'Issues hangs the subtasks of a moved issue under its new top-level ancestor in the same delta',async t=>{
  const {source,state}=await setup(t);
  const first=await source.issues(sourceProject,start,context);
  const later='2025-01-18T15:28:00Z';
  state.extra.push(issueRow(105,{subject:'Склад Б',created_on:later,updated_on:later}) as never);
  const move={id:204,user:planner,notes:'',created_on:later,updated_on:later,private_notes:false,
    details:[{property:'attr',name:'parent_id',old_value:null,new_value:'105'}]};
  state.edits.set(101,{parent:{id:105},updated_on:later,journals:[publicNote,privateNote,move]});
  const delta=await source.changes(sourceProject,{page:null,watermark:first.watermark},context);
  assert.deepEqual(delta.items.map(shown).map(issue=>[issue.id,issue.parent?.id??null,issue.type.id]),
    [['102','105','2:subtask'],['103','105','1:subtask'],['101','105','1:subtask'],['105',null,'1']],
    'the unchanged subtasks move first, so the former top-level issue has no subtasks when it becomes one');
});

test(redmineDocs+'Issues embeds the images attached to the issue in its text and notes',async t=>{
  const {source,state}=await setup(t);
  const localId=randomUUID();
  const attachmentReferences=async(ids:string[])=>new Map(ids.map(id=>[id,[{file:'31',reference:'waybill.txt',localId}]]));
  const embedded=async(description:string)=>{
    state.edits.set(101,{description});
    const before=shown(await source.readIssue!(sourceProject,issue101,context));
    assert.ok(before.description.warnings.includes('unmapped-attachment'),'an image waits for its file: '+description);
    const after=shown(await source.readIssue!(sourceProject,issue101,{...context,attachmentReferences}));
    return documentReferences(after.description.document!).mediaIds;
  };
  assert.deepEqual(await embedded('h2. Схема\r\n\r\n!waybill.txt!'),[localId],'Textile');
  assert.deepEqual(await embedded('## Схема\r\n\r\n![накладная](waybill.txt)'),[localId],'Markdown');
  state.edits.set(101,{journals:[{...publicNote,notes:'Фото накладной: !waybill.txt!'}]});
  const notes=await source.details(sourceProject,issue101,'comment',null,{...context,attachmentReferences});
  const note=notes.items.find((item):item is Extract<SourceItem,{kind:'comment'}>=>item.kind==='comment')!;
  assert.deepEqual(documentReferences(note.body.document!).mediaIds,[localId]);
  const seen:string[]=[];
  const batch=await source.beginAttachments!(sourceProject,issue101);
  await readText(await batch.read('31',1024,reference=>seen.push(reference)));
  assert.deepEqual(seen,['waybill.txt'],'a downloaded file is known by the name the text uses');
});
