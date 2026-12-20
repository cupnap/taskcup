import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {ProjectDetails} from '../src/modules/peer-sync/project-details';
import {catchUp,connectedSite,project,reports,transferProject} from './fixtures/azure-devops-transfer';
import {jamal} from './fixtures/project-source-azure-devops';
import {until} from './fixtures/webhooks';

// https://learn.microsoft.com/en-us/azure/devops/integrate/concepts/rate-limits: one allowance covers the list of pictures, their files
// and the check that follows. Every turn of the transfer gets `budget` requests, and Azure answers 429 to the rest.
for (const budget of [3,7,20]) for (const withFiles of [false,true])
  test('every turn with '+budget+' requests saves something until all pictures '+(withFiles?'and files ':'')+'of a discussion are here',async t=>{
    const f=await connectedSite(t),item=f.state.items.find(row=>row.id===102)!;
    const address=(id:string)=>f.base+'/'+project.id+'/_apis/wit/attachments/'+id+'?fileName=photo.png';
    const picture=(id:string)=>'<img src="'+address(id)+'">';
    const [described,first,second,third,late]=Array.from({length:5},()=>randomUUID());
    const files=withFiles?Array.from({length:4},()=>randomUUID()):[];
    for (const id of [described!,first!,second!,third!,late!,...files]) f.state.files.set(id,Buffer.from('photo '+id));
    item.fields['System.Description']='<p>Inspection '+picture(described!)+'</p>';
    item.relations=files.map((id,index)=>({rel:'AttachedFile',url:f.base+'/_apis/wit/attachments/'+id,attributes:{id:index+1,name:'log-'+index+'.txt',
      authorizedDate:'2025-01-18T09:00:00Z',resourceCreatedDate:'2025-01-18T09:00:00Z',resourceModifiedDate:'2025-01-18T09:00:00Z',resourceSize:('photo '+id).length}}));
    const texts=['Shelf',picture(first!),'Drawer',picture(second!)+picture(third!)+picture(first!),...Array.from({length:7},(_,index)=>'Row '+index),picture(late!)];
    f.state.comments.splice(0,f.state.comments.length,...texts.map((text,index)=>({workItemId:102,commentId:100+index,version:1,text:'<p>'+text+'</p>',
      createdBy:jamal,createdDate:new Date(Date.parse('2025-01-18T09:00:00Z')+index*60_000).toISOString(),modifiedBy:jamal,
      modifiedDate:'2025-01-19T09:00:00Z',isDeleted:false,url:''})));
    item.fields['System.CommentCount']=texts.length;
    f.state.commentsPerPage=1;
    f.state.retryAfter='1';
    const saved=async()=>JSON.stringify((await f.db.pool.query(`SELECT (SELECT count(*)::int FROM peer_sync_items WHERE kind='attachment') AS files,
      (SELECT jsonb_agg(jsonb_build_array(binding_id,kind,cursor,withdrawing) ORDER BY binding_id,kind) FROM peer_project_detail_pages) AS pages`)).rows[0]);
    const idle:number[]=[];
    let turns=0;
    const advance=ProjectDetails.prototype.advance;
    t.mock.method(ProjectDetails.prototype,'advance',async function (this:ProjectDetails,...args:Parameters<typeof advance>) {
      const {rows:[next]}=await f.db.pool.query<{kind:string}>('SELECT kind FROM peer_project_detail_pages WHERE site_id=$1 ORDER BY binding_id,kind LIMIT 1',[args[0].siteId]);
      if (next?.kind!=='attachment') return advance.apply(this,args);
      const before=await saved();
      turns++;
      f.state.budget=budget;
      try {return await advance.apply(this,args);}
      finally {
        f.state.budget=undefined;
        if (await saved()===before) idle.push(turns);
      }
    });
    // The wait Azure asked for passes at once.
    const waits=setInterval(()=>{void f.db.pool.query(`UPDATE peer_project_passes SET ready_at=clock_timestamp() WHERE lease IS NULL
      AND EXISTS(SELECT FROM peer_project_detail_pages WHERE site_id=peer_project_passes.site_id)`).catch(()=>{});},50);
    t.after(()=>clearInterval(waits));
    const transferred=transferProject(f,{files:true});
    await until(async()=>idle.length>2 || turns>80 || (await f.db.pool.query(`SELECT FROM peer_project_passes p WHERE p.phase='changes' AND p.lease IS NULL
      AND NOT EXISTS(SELECT FROM peer_project_detail_pages d WHERE d.site_id=p.site_id)`)).rowCount || undefined,'the transfer does not end',20_000).finally(()=>transferred.catch(()=>{}));
    assert.deepEqual(idle,[],'turns that saved nothing, of '+turns);
    const stored=async()=>(await f.db.pool.query<{id:string}>(`SELECT r.remote_id AS id FROM peer_sync_items r JOIN issue_attachments a ON a.id=r.local_id
      WHERE r.kind='attachment' AND a.issue_id IS NOT NULL ORDER BY r.remote_id`)).rows.map(row=>row.id);
    assert.deepEqual(await stored(),[described,first,second,third,late,...files].sort());
    const pass=await transferred;
    assert.deepEqual(await reports(f,pass.site,'retry','unavailable','invalid-response'),[]);

    // A picture and a file leave the work item, and the same allowance is enough to make sure of it.
    f.state.comments.at(-1)!.text='<p>Removed</p>';
    item.relations=item.relations!.slice(1);
    item.rev++;
    item.fields['System.Rev']=item.rev;
    item.fields['System.ChangedDate']=f.state.now.toISOString();
    turns=0;
    await catchUp(f);
    assert.ok(turns>1,'the work item was not read again');
    assert.deepEqual(idle,[],'turns that saved nothing, of '+turns);
    assert.deepEqual(await stored(),[described,first,second,third,...files.slice(1)].sort());
  });
