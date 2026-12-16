import assert from 'node:assert/strict';
import {test} from 'node:test';
import {markdownToDocument,type RichDocument} from '@taskcup/shared';
import {fingerprints} from '../src/modules/peer-sync/field-merge';
import {acknowledgeWrite,planWriteback,shownDescription} from '../src/modules/peer-sync/project-writeback-merge';
import {sourceMarkdown} from '../src/modules/peer-sync/providers/writeback-text';
import {writebackDescription} from '../src/modules/peer-sync/writeback-description';

const base={title:'Поставка',description:'Сверить накладные',labels:[] as string[],dueDate:null as string|null,status:'s',priority:'p'};
const at=Date.parse('2026-12-10T10:00:00Z');

// The write was saved as pending, the request failed before the source applied it, and a person then edited the
// description in the source. The source shows neither the baseline nor what was sent, so the two edits meet as a conflict.
test('a pending description write is acknowledged only by the text it sent, not by a source edit made instead',()=>{
  const baseline={local:fingerprints(base),remote:fingerprints(base),mappings:{}};
  const sent=fingerprints({...base,description:'Правка в **Taskcup**'});
  const pending={...baseline,pending:{fields:['description'] as const,local:{description:sent.description},
    shown:{description:shownDescription({document:markdownToDocument('Правка в **Taskcup**')})}}};
  const sides=(remote:typeof sent)=>({local:sent,remote,localTimes:{},localUpdated:at,remoteUpdated:at+1000,observedAt:at+60_000});
  const edited=fingerprints({...base,description:'Правка человека в источнике'});
  const plan=planWriteback(['title','description'],acknowledgeWrite(pending,edited,{text:'Правка человека в источнике'}),
    sides(edited),false);
  assert.deepEqual(plan.conflicts,[{field:'description',winner:'remote'}],
    'Taskcup keeps "Правка в Taskcup" and the source "Правка человека в источнике": the later source edit wins as a conflict');
  // The source holds the sent text in its own markup: the write landed and its copy is not a source edit.
  const landed=fingerprints({...base,description:'Правка в <b>Taskcup</b>'});
  assert.deepEqual(planWriteback(['title','description'],acknowledgeWrite(pending,landed,{text:'Правка в\nTaskcup'}),
    sides(landed),false),{outbound:[],inbound:[],conflicts:[],kept:false});
});

// In-app links other than /browse and /api keep only their text in what the source receives.
test('relative Taskcup addresses other than issue links do not reach the source',async()=>{
  const client={query:async(sql:string)=>({rows:sql.includes('admin_site_setting')?[{value:null}]:[]})} as never;
  const document:RichDocument={type:'doc',version:1,content:[{type:'paragraph',content:[
    {type:'text',text:'доска',marks:[{type:'link',attrs:{href:'/projects/SHOP/board'}}]},{type:'text',text:' и '},
    {type:'text',text:'фильтр',marks:[{type:'link',attrs:{href:'/issues?filter=17'}}]}]}]};
  const description=await writebackDescription(client,'site','binding',{description:'доска и фильтр',document,plain:false});
  const markdown=sourceMarkdown(description);
  assert.doesNotMatch(markdown,/\]\(\//u,'source text: '+markdown);
});
