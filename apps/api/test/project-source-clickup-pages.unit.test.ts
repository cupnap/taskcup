import assert from 'node:assert/strict';
import {test} from 'node:test';
import {SourceFailure,type InventoryPage,type InventoryProgress,type RecordProblem,type SourceIssue} from '../src/modules/peer-sync/project-source';
import {listedIssueIds} from '../src/modules/peer-sync/project-cutover';
import {withDefinitions,withMissing} from '../src/modules/peer-sync/project-environment-definitions';
import {clickUpEnvironment} from '../src/modules/peer-sync/providers/clickup-environment';
import type {ClickUpClient} from '../src/modules/peer-sync/providers/clickup-http';
import {listedClickUpIssueIds,readClickUpTask,searchClickUpTasks} from '../src/modules/peer-sync/providers/clickup-search';

// Response shapes: https://developer.clickup.com/reference/getfilteredteamtasks, /gettasks, /getfolders, /getlists,
// /getfolderlesslists and /gettask. https://developer.clickup.com/docs/rate-limits allows 100 requests a minute.
const project={id:'9001-790',key:'PRODUCT',name:'Product'},context={projectKey:'PRODUCT'};
const created=1_735_725_600_000,minuteLimit=100;
type Row={id:string;list:{id:string}} & Record<string,unknown>;
const task=(id:string,fields:Record<string,unknown>={}):Row=>({id,name:'Count stock',description:'',markdown_description:'',
  date_created:String(created),date_updated:String(created),status:{status:'in progress',type:'custom'},archived:false,assignees:[],tags:[],
  parent:null,top_level_parent:null,priority:null,due_date:null,list:{id:'1501'},space:{id:'790'},...fields});
const checklists=[{id:'c1',name:'Before shipping',orderindex:0,items:[]}];
const number=(index:number)=>String(index).padStart(4,'0');

type Place={id:string;name:string;archived?:boolean;lists?:Place[];fields?:object[];statuses?:object[]};
// Tasks of archived folders and lists are in the workspace search only when `archivedSearched` is set: the reference does not say.
function workspace(tasks:Row[],places:{folders?:Place[];lists?:Place[];hidden?:string[];broken?:string[];archivedSearched?:boolean}={}) {
  const {folders=[],lists=[{id:'1501',name:'Backlog'}]}=places;
  const state={requests:0,refusals:0,limit:minuteLimit};
  const all=[...folders.flatMap(folder=>(folder.lists??[]).map(list=>({...list,archived:folder.archived||list.archived}))),...lists];
  const archivedLists=new Set(all.filter(list=>list.archived).map(list=>list.id));
  const named=(rows:Place[],archived:boolean)=>rows.filter(row=>Boolean(row.archived)===archived).map(({id,name})=>({id,name}));
  const page=(rows:Row[],index:unknown)=>{
    const start=Number(index??0)*100;
    return {tasks:rows.slice(start,start+100),last_page:rows.length<=start+100};
  };
  const answer=(path:string,query:Record<string,unknown>)=>{
    const archived=query.archived===true;
    if (path==='/space/790/folder') return {folders:folders.filter(row=>Boolean(row.archived)===archived)
      .map(({id,name,lists:own=[]})=>({id,name,hidden:false,lists:named(own,false)}))};
    if (path==='/space/790/list') return {lists:named(lists,archived)};
    const folder=/^\/folder\/(\d+)\/list$/u.exec(path);
    if (folder) return {lists:named(folders.find(row=>row.id===folder[1])?.lists??[],archived)};
    const list=/^\/list\/(\d+)\/task$/u.exec(path);
    if (list) return page(tasks.filter(row=>row.list.id===list[1] && (row.archived!==false)===archived),query.page);
    if (path==='/team/9001/task') {
      const field=query.order_by==='updated'?'date_updated':'date_created';
      const above=Number(query[field+'_gt']??-1),below=Number(query[field+'_lt']);
      return page(tasks.filter(row=>row.archived===false && (places.archivedSearched || !archivedLists.has(row.list.id)) &&
        (row[field]===undefined || Number(row[field])>above && Number(row[field])<below))
        .sort((a,b)=>Number(a[field]??0)-Number(b[field]??0)),query.page);
    }
    if (path==='/team/9001/custom_item') return {custom_items:[]};
    const detail=/^\/list\/(\d+)(\/field)?$/u.exec(path),place=all.find(row=>row.id===detail?.[1]);
    if (place) return detail![2]?{fields:place.fields??[]}:{...place,statuses:place.statuses??[{status:'in progress',type:'custom'}]};
    const id=path.slice('/task/'.length),row=tasks.find(candidate=>candidate.id===id);
    if (!row || places.hidden?.includes(id)) throw new SourceFailure('unavailable');
    return places.broken?.includes(id)?{...row,status:null}:row;
  };
  const request=()=>{
    if (++state.requests>state.limit) {state.refusals++;throw new SourceFailure('retry',60_000);}
  };
  const client={clock:async()=>{request();return created+1_000_000;},
    get:async(path:string,query:Record<string,unknown>={})=>{request();return answer(path,query);}} as unknown as ClickUpClient;
  return {client,state};
}

// Reads like the transfer worker: a refused call repeats from the same cursor in the next minute.
async function readAll({client,state}:ReturnType<typeof workspace>) {
  const items:SourceIssue[]=[],problems:RecordProblem[]=[];
  let page:string|null=null;
  for (let call=0;call<60;call++) {
    state.requests=0;
    try {
      const result=await searchClickUpTasks(client,project,{page,watermark:null},context,false);
      items.push(...result.items);
      problems.push(...result.problems??[]);
      if (result.next===null) return {items,problems,finished:true};
      page=result.next;
    } catch (error) {
      if (!(error instanceof SourceFailure) || error.reason!=='retry') throw error;
    }
  }
  return {items,problems,finished:false};
}
const available=(issue:SourceIssue|undefined)=>{
  assert.ok(issue?.availability==='available',JSON.stringify(issue));
  return issue;
};
const idsOf=(items:SourceIssue[])=>items.map(item=>item.id).sort();

test('tasks created at one moment are read in parts when each needs its own record',async()=>{
  const rows=Array.from({length:130},(_,index)=>task('86b'+number(index),{checklists}));
  const source=workspace(rows),result=await readAll(source);
  assert.ok(result.finished,'the transfer must get past the page');
  assert.deepEqual(idsOf(result.items),idsOf(rows as never),'every task arrives once');
  assert.equal(source.state.refusals,0);
});

test('ancestors read for nested subtasks count towards the request limit',async()=>{
  const chain=(index:number)=>Array.from({length:8},(_,depth)=>task('86c'+depth+number(index),{
    date_created:String(created+index*10+depth),parent:depth?'86c'+(depth-1)+number(index):null,...depth&&{top_level_parent:undefined}}));
  const rows=Array.from({length:26},(_,index)=>chain(index)).flat();
  const source=workspace(rows),result=await readAll(source);
  assert.ok(result.finished,'the transfer must get past the page');
  assert.deepEqual(idsOf(result.items),idsOf(rows as never));
  assert.equal(source.state.refusals,0);
  for (const item of result.items) if (!item.id.startsWith('86c0')) assert.equal(available(item).parent?.id,'86c0'+item.id.slice(4));
});

for (const archivedSearched of [false,true])
  test('tasks of archived folders and lists arrive, archived or not; the search '+(archivedSearched?'lists':'leaves out')+' them',async()=>{
    const folders=[{id:'45',name:'Docks',lists:[{id:'1501',name:'Backlog'},{id:'1502',name:'Winter',archived:true}]},
      {id:'46',name:'Old yard',archived:true,lists:[{id:'1503',name:'Repairs'},{id:'1504',name:'Closed',archived:true}]}];
    const lists=[{id:'1505',name:'Ideas',archived:true}];
    const rows=['1501','1502','1503','1504','1505'].flatMap((list,index)=>[task('86b'+index+'a',{list:{id:list}}),
      task('86b'+index+'b',{list:{id:list},archived:true})]);
    const source=workspace(rows,{folders,lists,archivedSearched}),result=await readAll(source);
    assert.ok(result.finished);
    assert.deepEqual([...new Set(idsOf(result.items))],idsOf(rows as never));
    for (const item of result.items) assert.equal(available(item).labels.includes('archived'),item.id.endsWith('b'),item.id);
    source.state.requests=0;
    assert.deepEqual([...await listedClickUpIssueIds(source.client,project)].sort(),idsOf(rows as never),
      'a task found both by the search and in its list counts once');
  });

test('a task the archive returns without the archived flag is transferred as archived',async()=>{
  const {items,problems}=await readAll(workspace([task('86b1',{archived:undefined})]));
  assert.deepEqual([idsOf(items),problems],[['86b1'],[]]);
  assert.ok(available(items[0]).labels.includes('archived'));
});

test('an archived task keeps its status and carries the archived label',async()=>{
  const tags=Array.from({length:30},(_,index)=>({name:'tag '+index}));
  const {client}=workspace([task('86b1',{archived:true,tags}),task('86b2',{tags})]);
  const archived=available(await readClickUpTask(client,project,{id:'86b1',key:'CU86B1-1'},context));
  const active=available(await readClickUpTask(client,project,{id:'86b2',key:'CU86B2-1'},context));
  assert.deepEqual([archived.status,active.status],[{id:'in progress',name:'in progress'},{id:'in progress',name:'in progress'}]);
  assert.equal(archived.labels[0],'archived','the mark is not the label that gets lost over the limit');
  assert.deepEqual(archived.lostLabels,['tag 29']);
  assert.ok(!active.labels.includes('archived'));
});

test('one unreadable or vanished task does not stop its page',async()=>{
  const rows=[task('86b1',{date_created:undefined}),task('86b2'),task('86b3',{checklists}),task('86b4',{checklists}),
    task('86b5',{archived:true,date_updated:'yesterday'}),task('86b6',{archived:true}),{...task('x'),id:{},archived:false} as unknown as Row];
  const {items,problems,finished}=await readAll(workspace(rows,{hidden:['86b3'],broken:['86b4']}));
  assert.ok(finished);
  assert.deepEqual(items.map(item=>[item.id,item.availability]).sort(),[['86b2','available'],['86b3','unavailable'],['86b6','available']]);
  assert.deepEqual([...new Set(problems.map(problem=>problem.reason))],['invalid-record']);
  assert.deepEqual([...new Set(problems.map(problem=>problem.id))].filter(id=>id.startsWith('86b')).sort(),['86b1','86b4','86b5']);
  assert.ok(problems.some(problem=>!problem.id.startsWith('86b')),'a record without an identifier is counted too');
});

test('a loop in the parents of a task is cut at the task and reported',async()=>{
  const nested=(id:string,parent:string)=>task(id,{parent,top_level_parent:undefined});
  const {client}=workspace([nested('86b1','86b2'),nested('86b2','86b1'),nested('86b3','86b1'),nested('86b4','86b3'),nested('86b5','86b5'),
    task('86b6',{parent:'86b7',top_level_parent:'86b6'})]);
  const placed=async(id:string)=>{
    const {parent,parentLoop,nested:deep,links}=available(await readClickUpTask(client,project,{id,key:'CU-1'},context));
    return {parent:parent?.id??null,loop:parentLoop??false,nested:deep??false,linked:links.map(link=>link.other.id)};
  };
  assert.deepEqual(await placed('86b1'),{parent:null,loop:true,nested:false,linked:['86b2']});
  assert.deepEqual(await placed('86b2'),{parent:null,loop:true,nested:false,linked:['86b1']});
  assert.deepEqual(await placed('86b3'),{parent:'86b1',loop:false,nested:false,linked:[]});
  assert.deepEqual(await placed('86b4'),{parent:'86b1',loop:false,nested:true,linked:['86b3']});
  assert.deepEqual(await placed('86b5'),{parent:null,loop:true,nested:false,linked:[]});
  assert.deepEqual(await placed('86b6'),{parent:null,loop:true,nested:false,linked:['86b7']});
});

const season=(index:number,archived:boolean):Place=>({id:String(3000+index),name:'Season '+index,archived});

// One turn of the transfer may read a page, find the catalogue changed and read the page again. `shared`: other work of the
// transfer has already spent a part of the minute, so a window starts only after a refusal.
async function transferAll({client,state}:ReturnType<typeof workspace>,shared:boolean) {
  const items:SourceIssue[]=[],problems:RecordProblem[]=[];
  let page:string|null=null,largest=0,windows=1;
  for (let turn=0;turn<5000;turn++) {
    if (!shared) state.requests=0;
    const before=state.requests;
    try {
      const read=()=>searchClickUpTasks(client,project,{page,watermark:null},context,false);
      if (page===null) {await read();await clickUpEnvironment(client,project);}
      const result=await read();
      items.push(...result.items);
      problems.push(...result.problems??[]);
      largest=Math.max(largest,state.requests-before);
      if (result.next===null) return {items,problems,largest,windows};
      assert.notEqual(result.next,page,'a call must get further');
      page=result.next;
    } catch (error) {
      if (!(error instanceof SourceFailure) || error.reason!=='retry') throw error;
      assert.notEqual(before,0,'a turn of its own minute must not be refused');
      state.requests=0;
      windows++;
    }
  }
  return assert.fail('the transfer must finish');
}

for (const count of [0,1,51,200]) for (const archived of [true,false])
  test('a space of '+count+(archived?' archived':'')+' lists is read to the end whatever share of its tasks cannot be read',async()=>{
    const lists=Array.from({length:count},(_,index)=>season(index,archived));
    for (const unreadable of [0,0.5,1]) for (const shared of [false,true]) {
      const rows=lists.flatMap((list,index)=>Array.from({length:index<4?25:index%3},(_,part)=>
        task('86d'+number(index)+number(part),{list:{id:list.id},archived:index%2===0,checklists})));
      const broken=rows.filter((_,index)=>index%10<unreadable*10).map(row=>row.id),left=new Set(broken);
      const result=await transferAll(workspace(rows,{lists,broken}),shared),name=JSON.stringify({unreadable,shared});
      assert.deepEqual([...new Set(idsOf(result.items))],idsOf(rows.filter(row=>!left.has(row.id)) as never),name);
      assert.deepEqual([...new Set(result.problems.map(problem=>problem.id))].sort(),[...broken].sort(),'every unreadable task is reported '+name);
      assert.ok(result.largest<=minuteLimit,name);
    }
  });

// Keeps the pages like the database does. `minutes` counts the attempts, a minute apart, each with a full limit of requests.
async function inventory({client,state}:ReturnType<typeof workspace>,between:(minute:number)=>void=()=>{},attempts=10) {
  let pages:(Omit<InventoryPage,'age'> & {minute:number})[]=[],minutes=1,renewed=false;
  const progress:InventoryProgress={read:async()=>pages.map(({minute,...page})=>({...page,age:(minutes-minute)*60_000})),
    save:async(found,next)=>{if (next!==null) pages=[...pages,{ids:found,next,minute:minutes}];},
    restart:async(keep=0)=>{pages=pages.slice(0,keep);},renewed:()=>{renewed=true;}};
  for (;;minutes++) {
    state.requests=0;
    try {return {ids:[...await listedClickUpIssueIds(client,project,progress)].sort(),minutes,renewed};}
    catch (error) {
      assert.ok(error instanceof SourceFailure && error.reason==='retry');
      assert.ok(minutes<attempts,'the check must finish');
      between(minutes);
    }
  }
}

test('the check before disconnecting reads 200 archived lists in parts, each minute from where the last one stopped',async()=>{
  const lists=Array.from({length:200},(_,index)=>season(index,true));
  const rows=lists.map((list,index)=>task('86d'+number(index),{list:{id:list.id},archived:true}));
  const {ids,minutes}=await inventory(workspace(rows,{lists}));
  assert.deepEqual(ids,idsOf(rows as never));
  assert.ok(minutes>1);
});

test('the check before disconnecting reads the numbers of the tasks and none of their records',async()=>{
  const rows=Array.from({length:1000},(_,index)=>task('86b'+number(index),{date_created:String(created+index),checklists}));
  const source=workspace(rows),{ids}=await inventory(source);
  assert.deepEqual(ids,idsOf(rows as never));
  assert.ok(source.state.requests<=20,source.state.requests+' requests');
});

test('an interrupted check sees the tasks deleted and moved in since, and goes on with the archive',async()=>{
  const lists=[{id:'1501',name:'Backlog'},...Array.from({length:200},(_,index)=>season(index,true))];
  const rows=[...Array.from({length:150},(_,index)=>task('86b'+number(index),{date_created:String(created+index)})),
    ...lists.slice(1).map((list,index)=>task('86d'+number(index),{list:{id:list.id},archived:true}))];
  const {ids,minutes,renewed}=await inventory(workspace(rows,{lists}),minute=>{
    rows.splice(0,1);
    rows.push(task('86c'+number(minute),{date_created:String(created-minute)}));
  });
  assert.ok(minutes>2 && renewed);
  assert.deepEqual(ids,idsOf(rows as never));
});

test('a list of tasks too long for a minute is read in parts',async()=>{
  const rows=Array.from({length:12_000},(_,index)=>task('86b'+String(index).padStart(5,'0'),{date_created:String(created+index)}));
  const {ids,minutes,renewed}=await inventory(workspace(rows));
  assert.deepEqual([ids.length,minutes,renewed],[rows.length,2,false]);
});

// https://developer.clickup.com/docs/rate-limits counts the requests of the token, so other work may leave each attempt only a few.
test('a check left fewer requests than the active tasks need goes on from the pages the last attempt saved',async()=>{
  const rows=Array.from({length:3000},(_,index)=>task('86b'+String(index).padStart(4,'0'),{date_created:String(created+index)}));
  const source=workspace(rows);
  source.state.limit=10;
  const {ids,minutes,renewed}=await inventory(source);
  assert.deepEqual([ids,renewed],[idsOf(rows as never),false]);
  assert.ok(minutes>2,minutes+' attempts');
});

test('a check saved long ago lists the active tasks again from the start',async()=>{
  const rows=Array.from({length:150},(_,index)=>task('86b'+number(index),{date_created:String(created+index)})),source=workspace(rows);
  let restarted=false;
  const old={ids:['86bstale'],next:JSON.stringify({t:0,n:1,skip:[],from:null,until:created+1000,project:project.id,changes:false}),age:10*60_000};
  const progress:InventoryProgress={read:async()=>restarted?[]:[old],save:async()=>{},restart:async()=>{restarted=true;},renewed:()=>{}};
  assert.deepEqual([...await listedClickUpIssueIds(source.client,project,progress)].sort(),idsOf(rows as never));
  assert.ok(restarted);
});

test('a check whose first page was saved long ago lists the active tasks again, however recent its last page',async()=>{
  const rows=Array.from({length:150},(_,index)=>task('86b'+number(index),{date_created:String(created+index)})),source=workspace(rows);
  let restarted=false;
  const window=(n:number)=>JSON.stringify({t:0,n,skip:[],from:null,until:created+1000,project:project.id,changes:false});
  const chain=[{ids:['86bstale'],next:window(1),age:6*60_000},{ids:['86bmoved'],next:window(2),age:60_000}];
  const progress:InventoryProgress={read:async()=>restarted?[]:chain,save:async()=>{},restart:async()=>{restarted=true;},renewed:()=>{}};
  assert.deepEqual([...await listedClickUpIssueIds(source.client,project,progress)].sort(),idsOf(rows as never));
  assert.ok(restarted);
});

test('a check left fewer requests than the active tasks need goes on with the archive and lists the active tasks after it, all in parts',async()=>{
  const lists=Array.from({length:30},(_,index)=>season(index,true));
  const rows=[...Array.from({length:1000},(_,index)=>task('86b'+number(index),{date_created:String(created+index)})),
    ...lists.map((list,index)=>task('86d'+number(index),{list:{id:list.id},archived:true}))];
  const source=workspace(rows,{lists});
  source.state.limit=8;
  const {ids,minutes}=await inventory(source,()=>{},40);
  assert.deepEqual(ids,idsOf(rows as never));
  assert.ok(minutes>5,minutes+' attempts');
});

test('the active tasks listed again after the archive start over once their first page is old, and the archive stays',async()=>{
  const rows=Array.from({length:150},(_,index)=>task('86b'+number(index),{date_created:String(created+index)})),source=workspace(rows);
  const window=JSON.stringify({t:0,n:1,skip:[],from:null,until:created+1000,project:project.id,changes:false});
  const archive=(places:object[]|null)=>JSON.stringify({archive:{places,page:0,done:[]},until:created+1000,project:project.id});
  let saved:InventoryPage[]=[{ids:['86bgone'],next:archive(null),age:20*60_000},{ids:['86darchived'],next:archive([]),age:10*60_000},
    {ids:['86bstale'],next:window,age:6*60_000}];
  let kept:number|undefined,renewed=false;
  const progress:InventoryProgress={read:async()=>saved,save:async(found,next)=>{if (next!==null) saved=[...saved,{ids:found,next,age:0}];},
    restart:async(keep=0)=>{kept=keep;saved=saved.slice(0,keep);},renewed:()=>{renewed=true;}};
  assert.deepEqual([...await listedClickUpIssueIds(source.client,project,progress)].sort(),[...idsOf(rows as never),'86darchived'].sort());
  assert.deepEqual([kept,renewed],[2,true]);
});

test('a ClickUp task without Markdown has a description of plain text',async()=>{
  const {client}=workspace([task('86b1',{markdown_description:undefined,description:'Сверить накладные'}),task('86b2',{markdown_description:'**Сверить** накладные'})]);
  const plain=available(await readClickUpTask(client,project,{id:'86b1',key:'CU86B1-1'},context));
  const marked=available(await readClickUpTask(client,project,{id:'86b2',key:'CU86B2-1'},context));
  assert.deepEqual([plain.description.text,plain.description.plain,marked.description.plain],['Сверить накладные',true,undefined]);
});

test('an inventory goes on from the last saved page and refuses an issue listed twice',async()=>{
  const pages:(string|null)[]=[],saved=[{ids:['0'],next:'a'},{ids:['1'],next:'b'}];
  const progress={read:async()=>saved,save:async()=>{},restart:async()=>{},renewed:()=>{}};
  const read=(id:string)=>async(page:string|null)=>{
    pages.push(page);
    return {items:[{id,key:'A-'+id,availability:'available'} as SourceIssue],next:null,watermark:null};
  };
  assert.deepEqual([[...await listedIssueIds(read('2'),false,progress)],pages],[['0','1','2'],['b']]);
  await assert.rejects(listedIssueIds(read('1'),false,progress),{reason:'incomplete-search'});
});

// Definitions come with the values: https://developer.clickup.com/reference/gettask (custom_fields, status, list, folder).
const code={id:'5dc86497-098d-4bb0-87d6-cf28e43812e7',name:'Warehouse code',type:'short_text',type_config:{}};
const ramps=[{id:'0f52b1a5-1b4b-47a4-9b36-1a0d4b1f8a01',name:'North',orderindex:0},{id:'9b1d2c3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e',name:'South',orderindex:1}];
const ramp=(options:object[])=>({id:'c2b8d5b6-6a83-4b5c-8ef4-0d6d2a1f9e10',name:'Ramp',type:'drop_down',type_config:{options}});

for (const archived of [true,false])
  test('a task brings the fields, the status and the list '+(archived?'of an archived list ':'')+'the catalogue had no requests for',async()=>{
    const active=Array.from({length:archived?13:40},(_,index)=>({...season(index,false),fields:[ramp(ramps.slice(0,1))]}));
    const held=[{status:'On hold',type:'done'}];
    const own:Place={id:'1501',name:'Old warehouse',archived,fields:[code,ramp(ramps)],statuses:held};
    const row=task('86b1',{list:{id:'1501',name:'Old warehouse'},folder:{id:'45',name:'Docks',hidden:false},status:held[0],archived,
      custom_fields:[{...code,value:'ARCHIVE-17'},{...ramp(ramps),value:1},{...code,id:'unused',name:'Unused'}]});
    const source=workspace([row],{lists:[...active,own]});
    const environment=await clickUpEnvironment(source.client,project);
    assert.ok(source.state.requests<=30 && environment.partial,'the catalogue says that it is not complete');
    assert.ok(!environment.fields?.some(field=>field.id===code.id));
    let page:string|null=null,definitions:unknown;
    const found:SourceIssue[]=[];
    let learned=environment;
    do {
      source.state.requests=0;
      const result=await searchClickUpTasks(source.client,project,{page,watermark:null},{...context,environment},false);
      found.push(...result.items);
      definitions??=result.definitions;
      learned=withDefinitions(learned,result.definitions);
      page=result.next;
    } while (page!==null);
    assert.deepEqual({...available(found[0]).environment?.fields},{[code.id]:'ARCHIVE-17',[ramp([]).id]:{id:ramps[1]!.id,name:'South'}});
    const added=<T extends {id:string}>(after:T[]|undefined,before:T[]|undefined)=>
      (after??[]).filter(value=>!before?.some(known=>JSON.stringify(known)===JSON.stringify(value)));
    assert.deepEqual(added(learned.fields,environment.fields),[
      {id:ramp([]).id,name:'Ramp',kind:'single',global:false,options:ramps.map(({id,name})=>({id,name}))},{id:code.id,name:'Warehouse code',kind:'text',global:false}]);
    assert.deepEqual(added(learned.statuses,environment.statuses),[{id:'on hold',name:'On hold',category:'done'}]);
    assert.deepEqual(added(learned.components,environment.components),archived?[{id:'1501',name:'Docks / Old warehouse',archived:true}]:[]);
    assert.equal(withDefinitions(learned,definitions as never),learned,'what is known already changes nothing');
  });

// Other work on the same token leaves a part of the limit. A window starts after a refusal.
for (const left of [6,10,20,30,40,50,58])
  test('a space is read to the end with '+left+' requests a minute left on the token',async()=>{
    const lists=Array.from({length:12},(_,index)=>season(index,index%3===0)),folders=[{id:'45',name:'Docks',lists:[{id:'1501',name:'Backlog'}]}];
    const rows=[...lists,{id:'1501'}].flatMap((list,index)=>Array.from({length:8},(_,part)=>
      task('86d'+number(index)+number(part),{list:{id:list.id},archived:part%2===0,checklists})));
    const source=workspace(rows,{lists,folders}),{client,state}=source,items:SourceIssue[]=[];
    state.limit=left;
    let page:string|null=null,refused=0;
    const attempt=async<T>(read:()=>Promise<T>)=>{
      try {
        const result=await read();
        refused=0;
        return result;
      } catch (error) {
        assert.ok(error instanceof SourceFailure && error.reason==='retry');
        assert.ok(++refused<3,'a whole minute must bring something');
        state.requests=0;
      }
    };
    let environment;
    while (!environment) environment=await attempt(()=>clickUpEnvironment(client,project));
    do {
      const result=await attempt(()=>searchClickUpTasks(client,project,{page,watermark:null},{...context,environment},false));
      if (!result) continue;
      items.push(...result.items);
      page=result.next;
    } while (page!==null || !items.length);
    assert.deepEqual([...new Set(idsOf(items))],idsOf(rows as never));
  });

test('a catalogue read after the tasks is completed by them and not overridden',()=>{
  const [north,south]=ramps.map(({id,name})=>({id,name})),field=(name:string,...options:{id:string;name:string}[])=>
    ({id:'ramp',name,kind:'single' as const,global:false,options});
  const found={fields:[field('Ramp',north!,south!)],components:[{id:'1501',name:'Old warehouse',archived:true as const},{id:'1502',name:'Yard',archived:true as const}]};
  const listed={id:'1501',name:'Warehouse'},whole={fields:[field('Loading ramp',south!)],components:[listed]};
  assert.deepEqual(withMissing(whole,found),{...whole,statuses:undefined,components:[listed,found.components[1]]},'a renamed field and a removed option stay so');
  const partial={...whole,partial:true as const};
  assert.deepEqual(withMissing(partial,found).fields,[field('Loading ramp',south!,north!)],'what was not read may lack an option');
  assert.equal(withMissing(whole,{fields:found.fields}),whole);
});
