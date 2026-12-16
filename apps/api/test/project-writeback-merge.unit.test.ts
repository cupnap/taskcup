import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fingerprints} from '../src/modules/peer-sync/field-merge';
import {acknowledgeWrite,planWriteback,shownDescription} from '../src/modules/peer-sync/project-writeback-merge';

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
