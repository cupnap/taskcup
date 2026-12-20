import assert from 'node:assert/strict';
import {test} from 'node:test';
import {followPlaces,heldFields,heldProblems,refreshHeldValues} from '../src/modules/peer-sync/project-held-edits';
import {acknowledge,planWriteback,type WritebackBaseline} from '../src/modules/peer-sync/project-writeback-merge';

// A field value stands for its fingerprint. Each new date has a unique identity, so a second
// delivery of the same edit is detectable independently of the baseline maintained by the worker.
test('delayed edits preserve intent across 2500 seeded event sequences',()=>{
  let seed=0x5eed17;
  const draw=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)>>>8)%events.length;
  const events=['edit','revert','remote','refusal','lost','success','switch','off','on','read','refresh report','unread','match'] as const;
  const fields=['dueDate','title'] as const;
  for (let run=0;run<2500;run++) {
    const legacy=run%5===1;
    const source:Record<string,string>={delivery:legacy?'other':'first',launch:'second'};
    let place='delivery',enabled=true,date='edit-0',revision=0,basis='first',delivered=false;
    const known={dueDate:basis,title:'title'};
    let saved:WritebackBaseline={local:{...known},remote:{...known,dueDate:source[place]},mappings:legacy?{}:{dueDate:place},
      pending:{fields:['dueDate'],places:legacy?undefined:{dueDate:place},local:{dueDate:date}}};
    const sent=new Set<number>(),trace:string[]=[];
    let target=place;
    const bases:Record<string,string>={[place]:basis};
    let disputed=false;
    const prefix=run===0?['remote','refresh report','remote','refresh report','edit']:run===1?['read']:run===2?['lost','unread','revert']:[];
    for (let step=1;step<=36;step++) {
      const event=prefix[step-1]??events[draw()]!;
      trace.push(event);
      const context=()=>JSON.stringify({run,trace,date,basis,place,target,source});
      if (event==='remote') {source[place]='source-'+step;continue;}
      if (event==='match') source[place]=date;
      if (event==='off') enabled=false;
      if (event==='on') enabled=true;
      if (event==='switch') place=place==='delivery'?'launch':'delivery';
      if (event==='edit' || event==='revert') {
        const value=event==='edit'?'edit-'+step:bases[place];
        if (!value) continue;
        if (value===date) continue;
        revision++;
        basis=bases[place]??'unknown';
        target=place;
        date=value;
        delivered=date===basis;
        // A fresh write failed before delivery. Re-edits of an outstanding request use its stored intent.
        if (!saved.held && !saved.pending && !delivered)
          saved.pending={fields:['dueDate'],local:{dueDate:date},places:{dueDate:target}};
      }
      const local={dueDate:date,title:saved.local.title},remote={dueDate:source[place]!,title:'title-'+step};
      const unread=event==='unread';
      const reading={local,remote,disabled:!enabled,automatic:{dueDate:'delivery'},unread:unread?['dueDate']:[]};
      const next=followPlaces(fields,saved,{dueDate:place},reading);
      const plan=planWriteback(fields,next,{local,remote,localTimes:{},localUpdated:1,remoteUpdated:2,observedAt:3},false,heldFields(next));
      assert.ok(plan.inbound.includes('title') && !plan.kept,context());
      next.remote.title=next.local.title=remote.title;
      if (plan.outbound.includes('dueDate')) {
        assert.ok(enabled && !unread && !disputed && target===place && remote.dueDate===basis,context());
        assert.ok(!sent.has(revision),context());
        if (event==='refusal') next.held={dueDate:{local:date,remote:remote.dueDate}};
        else if (event==='lost' || event==='success') {
          source[place]=date;
          sent.add(revision);
          delivered=true;
          bases[place]=date;
          if (event==='success') acknowledge(next,'dueDate',date,date);
          else next.pending={fields:['dueDate'],local:{dueDate:date},places:{dueDate:place}};
        } else next.pending={fields:['dueDate'],local:{dueDate:date},places:{dueDate:place}};
      } else if (next.held?.dueDate) {
        assert.ok(!disputed || unread || remote.dueDate!==date,'equal values settle a dispute '+context());
        const reports=heldProblems({id:'1',key:'SHOP-1'},next,remote);
        if (next.held.dueDate.conflict || enabled && !unread && reports.some(row=>row.reason==='conflict')) disputed=true;
        if (enabled && !unread && target!==place && !disputed) bases[place]=remote.dueDate;
        if (event==='refresh report' && enabled && reports.length)
          refreshHeldValues(next,remote,{...remote,description:{text:'',warnings:[]}});
      } else {
        if (disputed) assert.ok(!unread && date===remote.dueDate,context());
        // A dispute ends where the source keeps the field now. Without one, an edit still waits for its own column.
        if ((disputed || place===target) && remote.dueDate===date) delivered=true;
        disputed=false;
        assert.ok(delivered,context());
        bases[place]=date=next.remote.dueDate=next.local.dueDate=remote.dueDate;
      }
      if (unread && saved.pending?.places?.dueDate===place) assert.ok(next.pending?.fields.includes('dueDate'),context());
      saved=next;
    }
  }
});
