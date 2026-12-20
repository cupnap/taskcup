import assert from 'node:assert/strict';
import {test} from 'node:test';
import {catchUp,connectedSite,project,reports,transferProject} from './fixtures/azure-devops-transfer';
import {until} from './fixtures/webhooks';
import {response} from './issues-fixture';

const photo='be304185-6f41-4cad-a057-8192a3b4c5d6';
const description='System.Description';

async function twoWay(...[t,prepare]:[Parameters<typeof connectedSite>[0],(f:Awaited<ReturnType<typeof connectedSite>>)=>void]) {
  const f=await connectedSite(t),item=f.state.items.find(row=>row.id===102)!;
  item.relations=[];
  prepare(f);
  const pass=await transferProject(f,{files:true});
  await response(await f.request(f.admin,f.action+'/control','POST',{...f.selection,operation:'enable-writeback'}),200);
  const {rows:[row]}=await f.db.pool.query<{id:string;key:string}>(`SELECT i.id,p.key||'-'||i.number AS key FROM issues i
    JOIN projects p ON p.id=i.project_id WHERE i.project_id=$1 AND i.number=102`,[pass.project]);
  const path='/issues/'+row!.key;
  const shown=async()=>response<{description:string;descriptionVersion:number}>(await f.request(f.admin,path),200);
  const edit=async(change:(text:string)=>string,fields:object={})=>{
    const {description:text,descriptionVersion}=await shown();
    await response(await f.request(f.admin,path,'PATCH',{...fields,description:change(text),descriptionVersion}),200);
  };
  return {...f,item,pass,issue:row!,shown,edit};
}

test('a picture Azure DevOps did not let Taskcup read survives a Taskcup edit of the text around it',async t=>{
  const f=await twoWay(t,({state,base})=>{
    state.items.find(row=>row.id===102)!.fields[description]=
      '<p>Inspection <img src="'+base+'/'+project.id+'/_apis/wit/attachments/'+photo+'?fileName=photo.png" alt="Inspection photo"></p>';
  });
  assert.ok((await reports(f,f.pass.site,'unavailable')).some(row=>row.id.includes(photo)),'the transfer names the picture it could not read');
  await f.edit(text=>text+' / Retest scheduled',{title:'Retest on Friday'});
  const refused=await until(async()=>(await reports(f,f.pass.site,'writeback-failed'))[0],'the report does not name the edit',20_000);
  assert.deepEqual(refused.warnings,['description:unmapped-file']);
  assert.match(String(f.item.fields[description]),new RegExp(photo));
  assert.equal(f.item.fields['System.Title'],'Retest on Friday','the title does not wait for the description');
  assert.match((await f.shown()).description,/Retest scheduled/,'Taskcup keeps its edit');

  f.item.fields[description]='<p>Inspection</p>';
  f.item.rev++;
  await f.edit(text=>text+' / Booked');
  await until(async()=>(await reports(f,f.pass.site,'conflict'))[0],'both sides changed the description, and the report does not say so',20_000);
  assert.equal(f.item.fields[description],'<p>Inspection</p>');
  await f.edit(()=>'Inspection');
  await until(async()=>(await reports(f,f.pass.site,'conflict','writeback-failed')).length?undefined:true,'the report outlives the conflict',20_000);
  await f.edit(text=>text+' / Booked');
  await until(async()=>/Booked/u.test(String(f.item.fields[description])) || undefined,'the edit did not leave once the picture was gone',20_000);
});

test('an Azure DevOps edit that lands between the merge and the write is not overwritten, and Taskcup keeps its own as a conflict',async t=>{
  const f=await twoWay(t,({state})=>{state.items.find(row=>row.id===102)!.fields[description]='<p>Inspection</p>';});
  let edits=0;
  // The write reads the work item by itself; the source edit arrives just before that.
  f.state.beforeItem=id=>{
    if (id!==102 || edits++) return;
    f.item.rev++;
    Object.assign(f.item.fields,{[description]:'<p>Inspection passed</p>','System.ChangedDate':new Date().toISOString()});
  };
  await f.edit(text=>text+' / Retest scheduled');
  const conflict=async()=>(await f.db.pool.query<{field:string;winner:string}>(`SELECT old_value#>>'{}' AS field,new_value#>>'{}' AS winner
    FROM issue_history WHERE issue_id=$1 AND field='peerSync.conflict'`,[f.issue.id])).rows[0];
  await until(async()=>await conflict() ?? (f.state.patches.length || undefined),'the edit did not settle',20_000);
  assert.equal(f.item.fields[description],'<p>Inspection passed</p>');
  assert.deepEqual(await conflict(),{field:'description',winner:'taskcup'},'the history tells which text Taskcup shows');
  await catchUp(f);
  assert.equal((await f.shown()).description,'Inspection / Retest scheduled');
  assert.equal(f.item.fields[description],'<p>Inspection passed</p>');
  assert.deepEqual((await reports(f,f.pass.site,'conflict')).map(row=>row.id),['102']);
  assert.deepEqual(await reports(f,f.pass.site,'writeback-failed'),[],'a changed revision is not a refusal');
});
