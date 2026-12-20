import assert from 'node:assert/strict';
import {test} from 'node:test';
import {emptyDocument,markdownToDocument,type RichDocument} from '@taskcup/shared';
import {fingerprints} from '../src/modules/peer-sync/field-merge';
import {followPlaces,heldFields,heldProblems} from '../src/modules/peer-sync/project-held-edits';
import {acknowledgeWrite,joinPending,planWriteback,sameDescription,shownDescription,type WritebackBaseline} from '../src/modules/peer-sync/project-writeback-merge';
import {plainText} from '../src/modules/peer-sync/providers/monday-values';

const base={title:'Поставка',description:'Сверить накладные',labels:[] as string[],dueDate:null as string|null,status:'s',priority:'p'};
const baseline={local:fingerprints(base),remote:fingerprints({...base,status:'remote-s',priority:'remote-p'}),mappings:{}};
const at=Date.parse('2026-12-10T10:00:00Z');
const sides=(local:Partial<typeof base>,remote:Partial<typeof base>,times:{local?:number;remote?:number}={})=>({
  local:fingerprints({...base,...local}),remote:fingerprints({...base,status:'remote-s',priority:'remote-p',...remote}),
  localTimes:{},localUpdated:times.local??at,remoteUpdated:times.remote??at-60_000,observedAt:at+60_000});

test('a Taskcup edit of a writable field goes to the source and a source edit stays incoming',()=>{
  const plan=planWriteback(['title','description'],baseline,sides({title:'Поставка 2'},{description:'Новая сверка'}),false);
  assert.deepEqual(plan,{outbound:['title'],inbound:['description'],conflicts:[],kept:false});
});

test('both sides editing one field resolve as pair synchronization with Jira does: the later source edit inside the window wins',()=>{
  const later=planWriteback(['title'],baseline,sides({title:'Местная'},{title:'Исходная'},{local:at,remote:at+30_000}),false);
  assert.deepEqual(later,{outbound:[],inbound:['title'],conflicts:[{field:'title',winner:'remote'}],kept:false});
  const earlier=planWriteback(['title'],baseline,sides({title:'Местная'},{title:'Исходная'},{local:at,remote:at-30_000}),false);
  assert.deepEqual(earlier,{outbound:['title'],inbound:[],conflicts:[{field:'title',winner:'taskcup'}],kept:false});
  const future=planWriteback(['title'],baseline,sides({title:'Местная'},{title:'Исходная'},{local:at,remote:at+120_000}),false);
  assert.deepEqual(future.conflicts,[{field:'title',winner:'taskcup'}],'a source time beyond the observation is not trusted');
});

test('the same new value on both sides is not a conflict',()=>{
  assert.deepEqual(planWriteback(['title','dueDate'],baseline,sides({title:'Одно',dueDate:'2026-12-31'},{title:'Одно',dueDate:'2026-12-31'}),false),
    {outbound:[],inbound:[],conflicts:[],kept:false});
});

test('a Taskcup edit the source cannot receive keeps the issue protected',()=>{
  assert.equal(planWriteback(['title'],baseline,sides({status:'other'},{}),false).kept,true);
  assert.equal(planWriteback(['title'],baseline,sides({dueDate:'2026-12-31'},{}),false).kept,true,'due date is not writable here');
  assert.equal(planWriteback(['title'],baseline,sides({},{}),true).kept,true,'assignee, type and parent edits count as kept');
  assert.equal(planWriteback(['title'],baseline,sides({},{status:'remote-other'}),false).kept,false,'source edits never protect');
});

test('an issue update time decides a conflict only when the conflicting fields are the only source edits since the last exchange',()=>{
  const separate=planWriteback(['title'],baseline,sides({title:'Местная'},{title:'Исходная',status:'remote-done'},{local:at,remote:at+30_000}),false);
  assert.deepEqual(separate.conflicts,[{field:'title',winner:'taskcup'}],'a later status edit in the source does not date its earlier title edit');
  const together=planWriteback(['title','description'],baseline,
    sides({title:'Местная',description:'Местная сверка'},{title:'Исходная',description:'Исходная сверка'},{local:at,remote:at+30_000}),false);
  assert.deepEqual(together.conflicts,[{field:'title',winner:'remote'},{field:'description',winner:'remote'}]);
});

test('a write interrupted before its acknowledgement is recognized on the next exchange',()=>{
  const sent=fingerprints({...base,title:'Отправлено',description:'Отправленное описание'});
  const pending={...baseline,pending:{fields:['title','description'] as const,local:{title:sent.title,description:sent.description},
    shown:{description:shownDescription({text:'Отправленное описание'})}}};
  const shown=(text:string)=>({text});
  const landed=acknowledgeWrite(pending,fingerprints({...base,status:'remote-s',priority:'remote-p',title:'Отправлено',description:'Описание в разметке источника'}),
    shown('Отправленное  описание'));
  assert.equal(landed.pending,undefined);
  const local=fingerprints({...base,title:'Отправлено',description:'Отправленное описание'});
  const remote=fingerprints({...base,status:'remote-s',priority:'remote-p',title:'Отправлено',description:'Описание в разметке источника'});
  assert.deepEqual(planWriteback(['title','description'],landed,{...sides({},{}),local,remote},false),
    {outbound:[],inbound:[],conflicts:[],kept:false},'the source copy of the written values is not a source edit');
  const lost=acknowledgeWrite(pending,fingerprints({...base,status:'remote-s',priority:'remote-p'}),shown(base.description));
  assert.deepEqual(planWriteback(['title','description'],lost,{...sides({},{}),local,remote:fingerprints({...base,status:'remote-s',priority:'remote-p'})},false).outbound,
    ['title','description'],'a write the source never applied is sent again');
  const other=fingerprints({...base,status:'remote-s',priority:'remote-p',title:'Чужая правка'});
  assert.deepEqual(planWriteback(['title'],acknowledgeWrite(pending,other,shown(base.description)),{...sides({},{}),local,remote:other},false).conflicts,
    [{field:'title',winner:'taskcup'}],'another title in the source is its own edit, not the sent one');
});

test('an edit made for one place waits for that place to return or for the next edit, and is never taken for a written one',()=>{
  const february='source-14-february',march='source-3-march',edit='taskcup-20-march';
  const saved={local:{dueDate:february},remote:{dueDate:february},mappings:{dueDate:'date4'}};
  const follow=(baseline:WritebackBaseline,place:string|undefined,local:string,remote:string)=>
    followPlaces(['title','dueDate'],baseline,place?{dueDate:place}:undefined,{local:{dueDate:local},remote:{dueDate:remote}});
  assert.deepEqual(follow(saved,'date4',edit,february),saved,'the same place holds nothing');
  const held=follow(saved,'date_live',edit,march);
  assert.deepEqual(held,{...saved,held:{dueDate:{place:'date_live',local:edit,remote:march}}});
  assert.deepEqual(follow(held,'date_live',edit,'source-11-march').held?.dueDate?.remote,'source-11-march','a change of the other place changes nothing');
  assert.deepEqual(follow(held,'date4',edit,february),saved,'the former place is back, and the edit is still to be written');
  const reported={...held,held:{dueDate:{...held.held.dueDate,display:'2025-03-03'}}};
  assert.deepEqual(follow(reported,'date_live','taskcup-25-march',march),{local:{dueDate:march},remote:{dueDate:march},mappings:{dueDate:'date_live'}},
    'the next edit is made for the new place');
  assert.deepEqual(follow(reported,'date_live',february,march),{local:{dueDate:march},remote:{dueDate:march},mappings:{dueDate:'date_live'}},'a revert targets the active place');
  assert.deepEqual(follow({...saved,mappings:{}},'date4',edit,february).held,{dueDate:{place:'date4',local:edit,remote:february}},
    'a baseline without a place does not tell which one the edit was made for');
  assert.deepEqual(follow({...saved,mappings:{}},'date4',february,february),saved);
  assert.deepEqual(follow(saved,undefined,edit,february).held,{dueDate:{place:'',local:edit,remote:february}},'the source has no place for the field now');
  assert.deepEqual(follow({...saved,mappings:{}},undefined,edit,february),{...saved,mappings:{}},'most sources keep every field in one place');
  const equal=follow(saved,'date_live',edit,edit);
  assert.deepEqual(equal.held,{dueDate:{place:'date_live',local:edit,remote:edit}},'the same value in another place settles nothing');
  assert.deepEqual(follow(equal,'date4',edit,february),saved);
});

test('a write without an answer is settled only by the place it was sent to',()=>{
  const hash=(dueDate:string)=>fingerprints({...base,dueDate});
  const baseline:WritebackBaseline={local:hash('2026-12-01'),remote:hash('2026-12-01'),mappings:{dueDate:'date4'},
    pending:{fields:['dueDate'],local:hash('2026-12-20'),places:{dueDate:'date4'}}};
  const sent=hash('2026-12-20'),read=(value:WritebackBaseline,place:string,due:string)=>acknowledgeWrite(value,hash(due),{text:base.description},{dueDate:place});
  const elsewhere=read(baseline,'date_live','2026-12-20');
  assert.deepEqual([elsewhere.local.dueDate,elsewhere.pending],[baseline.local.dueDate,{...baseline.pending,local:{dueDate:sent.dueDate},shown:{}}]);
  const landed=read(elsewhere,'date4','2026-12-20');
  assert.deepEqual([landed.local.dueDate,landed.remote.dueDate,landed.pending],[sent.dueDate,sent.dueDate,undefined]);
  assert.deepEqual([read(elsewhere,'date4','2026-12-01').local.dueDate,read(elsewhere,'date4','2026-12-01').pending],[baseline.local.dueDate,undefined]);
});

test('pending edit decision table covers all 24 column, value, re-edit and upgrade combinations',()=>{
  const base='2025-02-14',sent='2025-03-20',third='2025-04-04',revised='2025-05-01';
  const date=(dueDate:string)=>fingerprints({dueDate});
  for (const legacy of [false,true]) for (const place of ['date4','date_live']) for (const source of [base,sent,third]) for (const edit of [false,true]) {
    const saved:WritebackBaseline={local:date(base),remote:date(base),mappings:legacy?{}:{dueDate:'date4'},
      pending:{fields:['dueDate'],local:date(sent),...!legacy&&{places:{dueDate:'date4'}}}};
    const inputs={local:date(edit?revised:sent),remote:date(source),automatic:{dueDate:'date4'},description:{text:''}};
    const next=followPlaces(['dueDate'],saved,{dueDate:place},inputs);
    const plan=planWriteback(['dueDate'],next,{...sides({},{}),...inputs},false,heldFields(next));
    const decision=place!=='date4'?(edit?'conflict':'held-edit'):source===third?'conflict':source===sent && !edit?'settled':'send';
    const reports=heldProblems({id:'1',key:'BOARD-1'},next,inputs.remote);
    assert.deepEqual([plan.outbound,plan.inbound,reports.map(row=>row.reason),next.pending?.fields??[]],
      [decision==='send'?['dueDate']:[],[],['held-edit','conflict'].includes(decision)?[decision]:[],decision==='held-edit'?['dueDate']:[]],
      JSON.stringify({legacy,place,source,edit}));
    if (edit && decision==='send') assert.deepEqual([next.mappings.dueDate,next.remote.dueDate],[place,inputs.remote.dueDate]);
    if (decision==='settled') assert.equal(next.local.dueDate,inputs.local.dueDate);
  }
});

test('a missing basis or unread value cannot authorize a delayed write',()=>{
  const local=fingerprints({dueDate:'2025-03-20'}),remote=fingerprints({dueDate:'2025-02-14'});
  for (const missing of ['basis','reading']) {
    const saved={mappings:{dueDate:'date4'},local:remote,remote:missing==='basis'?{}:remote,held:{dueDate:{local:local.dueDate}}};
    const inputs={local,remote,unread:missing==='reading'?['dueDate' as const]:[]};
    const next=followPlaces(['dueDate'],saved,saved.mappings,inputs);
    assert.deepEqual(heldProblems({id:'1',key:'BOARD-1'},next,remote).map(row=>row.reason),['conflict'],missing);
  }
});

test('sending another field cannot move an unanswered date into the active column',()=>{
  const dueDate='2025-03-20',remote=fingerprints({dueDate}),local=fingerprints({title:'Dispatch',dueDate});
  const pending=joinPending({fields:['dueDate'],local:remote,places:{dueDate:'date4'}},
    {fields:['title'],local:{title:local.title},places:{dueDate:'date_live'}});
  const basis=fingerprints({title:'Delivery',dueDate:'2025-02-14'});
  const next=followPlaces(['dueDate','title'],{local:basis,remote:basis,mappings:{dueDate:'date4'},pending},
    {dueDate:'date_live'},{local,remote:local});
  assert.deepEqual([next.pending?.fields,next.mappings.dueDate,heldFields(next)],[['dueDate'],'date4',['dueDate']]);
});

test('a pending date without a basis stays conflicted even if its value matches',()=>{
  const local=fingerprints({dueDate:'2025-03-20'});
  const next=followPlaces(['dueDate'],{local:fingerprints({dueDate:null}),remote:{},mappings:{},
    pending:{fields:['dueDate'],local}},{dueDate:'date4'},{local,remote:local,automatic:{dueDate:'date4'}});
  assert.deepEqual(heldProblems({id:'1',key:'BOARD-1'},next,local).map(row=>row.reason),['conflict']);
});

test('a conflict read during an interrupted exchange cannot authorize a replacement before the report',()=>{
  const known=fingerprints({title:'Dispatch'}),remote=fingerprints({title:'Dispatch cancelled'});
  const saved:WritebackBaseline={local:known,remote:known,mappings:{},
    held:{title:{conflict:true,local:fingerprints({title:'Dispatch approved'}).title,remote:remote.title}}};
  const inputs={local:fingerprints({title:'Dispatch moved'}),remote};
  const next=followPlaces(['title'],saved,undefined,inputs);
  assert.deepEqual(heldProblems({id:'1',key:'SHOP-1'},next,remote).map(row=>row.reason),['conflict']);
});

test('a pending legacy field with divergent baselines stays conflicted through later reads',()=>{
  const local=fingerprints({title:'Dispatch on hold'}),remote=fingerprints({title:'Dispatch cancelled'});
  const saved:WritebackBaseline={local:fingerprints({title:'Dispatch'}),remote,mappings:{},pending:{fields:['title'],local}};
  const next=followPlaces(['title'],saved,undefined,{local,remote});
  const later=followPlaces(['title'],next,undefined,{local,remote});
  assert.deepEqual(heldFields(later),['title']);
});

test('a landed legacy write establishes a reliable basis for its undo',()=>{
  const local=fingerprints({title:'Dispatch'}),remote=fingerprints({title:'Dispatch cancelled'});
  const saved:WritebackBaseline={local,remote:fingerprints({title:'On hold'}),mappings:{},pending:{fields:['title'],local:remote}};
  const next=followPlaces(['title'],saved,undefined,{local,remote});
  const plan=planWriteback(['title'],next,{...sides({},{}),local,remote},false,heldFields(next));
  assert.deepEqual(plan.outbound,['title']);
});

test('a different column cannot repair a divergent legacy basis',()=>{
  const local=fingerprints({dueDate:'2025-03-20'}),remote=fingerprints({dueDate:'2025-04-04'});
  const saved:WritebackBaseline={local:fingerprints({dueDate:'2025-02-14'}),remote,mappings:{}};
  const automatic={dueDate:'date4'};
  const moved=followPlaces(['dueDate'],saved,{dueDate:'date_live'},{local,remote,automatic,legacy:true});
  const next=followPlaces(['dueDate'],moved,automatic,{local,remote,automatic});
  assert.deepEqual(heldProblems({id:'1',key:'SHOP-1'},next,remote).map(row=>row.reason),['conflict']);
});

test('an unread date cannot settle the undo of a request without a reply',()=>{
  const local=fingerprints({dueDate:'2025-02-14'}),remote=fingerprints({dueDate:'2025-03-20'}),places={dueDate:'date4'};
  const saved:WritebackBaseline={local,remote:local,mappings:places,pending:{fields:['dueDate'],local:remote,places}};
  const unread=followPlaces(['dueDate'],saved,places,{local,remote:local,unread:['dueDate']});
  const next=followPlaces(['dueDate'],unread,places,{local,remote});
  const plan=planWriteback(['dueDate'],next,{...sides({},{}),local,remote},false,heldFields(next));
  assert.deepEqual(plan.outbound,['dueDate']);
});

test('disputed descriptions agree by the text and the pictures they show, not by formatting',()=>{
  const picture:RichDocument['content'][number]={type:'mediaSingle',content:[{type:'media',attrs:{type:'file',id:'5b0c6d6e-2f4a-4c39-9a7e-0d7c4b1e9a10'}}]};
  const document=markdownToDocument('**Сверить** накладные\n\n- первый'),pictured={...document,content:[...document.content,picture]};
  assert.ok(sameDescription({document},{text:'Сверить накладные\n• первый'}));
  assert.ok(!sameDescription({document},{text:'Сверить накладные\n• второй'}));
  assert.ok(!sameDescription({document:pictured},{text:'Сверить накладные\n• первый'}),'the source has no picture');
  assert.ok(sameDescription({document:pictured},{document:pictured,text:''}));
  assert.ok(!sameDescription({document:emptyDocument()},{document:{type:'doc',version:1,content:[picture]},text:''}),'an only picture is not an empty text');
});

test('disputed descriptions with the same words still differ by where their links lead and which pictures they show',()=>{
  const linked=(href:string,text='Сверить [накладные]('+href+')')=>markdownToDocument(text);
  const shown=(document:RichDocument)=>({document,text:'Сверить накладные'});
  assert.ok(!sameDescription({document:linked('https://b.example/docs')},shown(linked('https://c.example/docs'))),'another address');
  assert.ok(sameDescription({document:linked('https://b.example/docs')},shown(linked('https://b.example/docs','**Сверить** [накладные](https://b.example/docs)'))),
    'formatting alone');
  const file='/api/issues/SHOP-1/attachments/5b0c6d6e-2f4a-4c39-9a7e-0d7c4b1e9a10',other='/api/issues/SHOP-1/attachments/0f0c6d6e-2f4a-4c39-9a7e-0d7c4b1e9a11';
  assert.ok(sameDescription({document:linked(file)},shown(linked(file))));
  assert.ok(!sameDescription({document:linked(file)},shown(linked(other))),'another file');
  assert.ok(sameDescription({document:markdownToDocument('Сверить [накладные](/browse/SHOP-2) и [план](https://b.example/plan)')},
    {document:markdownToDocument('Сверить накладные и [план](https://b.example/plan)'),text:'Сверить накладные и план'}),'a Taskcup address keeps only its text in the source');
  assert.ok(sameDescription({document:linked('https://b.example/docs')},{text:'Сверить накладные'}),'a plain text source keeps no address');
  const picture=(id:string):RichDocument['content'][number]=>({type:'mediaSingle',content:[{type:'media',attrs:{type:'file',id}}]});
  const pictured=(id:string)=>({...emptyDocument(),content:[...markdownToDocument('Сверить накладные').content,picture(id)]});
  assert.ok(!sameDescription({document:pictured('5b0c6d6e-2f4a-4c39-9a7e-0d7c4b1e9a10')},shown(pictured('0f0c6d6e-2f4a-4c39-9a7e-0d7c4b1e9a11'))),'another picture');
  assert.ok(sameDescription({document:pictured('5B0C6D6E-2F4A-4C39-9A7E-0D7C4B1E9A10')},shown(pictured('5b0c6d6e-2f4a-4c39-9a7e-0d7c4b1e9a10'))));
});

test('a dispute over a description whose link leads elsewhere on each side stays a dispute',()=>{
  const was=fingerprints({description:'Сверить накладные'}),mine='Сверить [накладные](https://b.example/docs)',theirs='Сверить [накладные](https://c.example/docs)';
  const local=fingerprints({description:mine}),remote=fingerprints({description:theirs});
  const saved:WritebackBaseline={local:{...was},remote:{...was},mappings:{},held:{description:{local:local.description,remote:was.description,conflict:true}}};
  const description={text:theirs,document:markdownToDocument(theirs),warnings:[]};
  const next=followPlaces(['description'],saved,undefined,{local,remote,description,localDescription:{document:markdownToDocument(mine)}});
  assert.deepEqual(heldFields(next),['description']);
  assert.equal(next.held?.description?.conflict,true);
});

// monday.com, Asana and ClickUp without Markdown keep the words alone: no file of a Taskcup description ever reaches them.
test('a dispute with a source of plain text ends once both sides have the same words, whatever files the Taskcup description shows',()=>{
  const file='/api/issues/SHOP-1/attachments/5b0c6d6e-2f4a-4c39-9a7e-0d7c4b1e9a10';
  const picture:RichDocument['content'][number]={type:'mediaSingle',content:[{type:'media',attrs:{type:'file',id:'0f0c6d6e-2f4a-4c39-9a7e-0d7c4b1e9a11'}}]};
  const pictured={...emptyDocument(),content:[...markdownToDocument('Сверить накладные').content,picture]};
  const was=fingerprints({description:'Сверить'}),description={...plainText('Сверить накладные'),plain:true as const},remote=fingerprints({description:description.text});
  for (const [name,document] of Object.entries({'a linked file':markdownToDocument('Сверить [накладные]('+file+')'),'a picture':pictured})) {
    const local=fingerprints({description:name});
    const saved:WritebackBaseline={local:{...was},remote:{...was},mappings:{},held:{description:{local:local.description,remote:was.description,conflict:true}}};
    const next=followPlaces(['description'],saved,undefined,{local,remote,description,localDescription:{document}});
    assert.deepEqual([heldFields(next),next.local.description,next.remote.description],[[],local.description,remote.description],name);
  }
  assert.ok(!sameDescription({document:pictured},{...description,...plainText('Сверить накладные и пломбы')}),'other words');
  assert.ok(!sameDescription({document:pictured},{text:'Сверить накладные',document:markdownToDocument('Сверить накладные')}),'a source with markup has no picture');
});

test('a refused description the source then shows in its own markup is settled without a dispute',()=>{
  const was=fingerprints({description:'Сверить накладные'}),edited='**Проверить** пломбы',description={text:'Проверить пломбы',warnings:[]};
  const local=fingerprints({description:edited}),localDescription={document:markdownToDocument(edited)};
  const saved:WritebackBaseline={local:{...was},remote:{...was},mappings:{},held:{description:{local:local.description,remote:was.description}}};
  const remote=fingerprints({description:description.text});
  const next=followPlaces(['description'],saved,undefined,{local,remote,description,localDescription});
  assert.deepEqual([heldFields(next),next.local,next.remote],[[],local,remote]);
  const unchanged=followPlaces(['description'],saved,undefined,{local,remote:was,description:{text:'Сверить накладные'},localDescription});
  assert.deepEqual(planWriteback(['description'],unchanged,{...sides({},{}),local,remote:was},false,heldFields(unchanged)).outbound,['description']);
});

test('equal dates in a chosen column also close an unanswered request to the earlier one',()=>{
  const local=fingerprints({dueDate:'2025-03-20'}),other=fingerprints({dueDate:'2025-03-03'}),chosen={dueDate:'date_live'},automatic={dueDate:'date4'};
  const saved:WritebackBaseline={local:fingerprints({dueDate:'2025-02-14'}),remote:fingerprints({dueDate:'2025-04-04'}),mappings:{},
    pending:{fields:['dueDate'],local}};
  const disputed=followPlaces(['dueDate'],saved,chosen,{local,remote:other,automatic});
  assert.deepEqual([disputed.held?.dueDate?.conflict,disputed.pending?.fields],[true,['dueDate']]);
  const settled=followPlaces(['dueDate'],disputed,chosen,{local,remote:local,automatic});
  const later=followPlaces(['dueDate'],settled,chosen,{local,remote:local,automatic});
  assert.deepEqual([settled.pending,heldFields(settled),heldFields(later),later.mappings],[undefined,[],[],chosen]);
});
