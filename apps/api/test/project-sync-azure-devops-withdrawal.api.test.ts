import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {ProjectDetails} from '../src/modules/peer-sync/project-details';
import {ProjectItemChanges} from '../src/modules/peer-sync/project-item-changes';
import {catchUp,connectedSite,directSource,project,transferProject} from './fixtures/azure-devops-transfer';
import {jamal} from './fixtures/project-source-azure-devops';

type Fixture=Pick<Awaited<ReturnType<typeof directSource>>,'state'|'base'>;
function discussion({state,base}:Fixture) {
  const item=state.items.find(row=>row.id===102)!,photo=randomUUID();
  const picture='<p><img src="'+base+'/'+project.id+'/_apis/wit/attachments/'+photo+'?fileName=photo.png"></p>';
  state.files.set(photo,Buffer.from('fixture picture'));
  item.relations=[];
  item.fields['System.Description']='<p>Inspection</p>';
  state.comments.splice(0,state.comments.length,...Array.from({length:12},(_,index)=>({workItemId:102,commentId:100+index,version:1,text:'<p>Shelf '+index+'</p>',
    createdBy:jamal,createdDate:'2025-01-18T09:00:00Z',modifiedBy:jamal,modifiedDate:'2025-01-19T09:00:00Z',isDeleted:false,url:''})));
  item.fields['System.CommentCount']=state.comments.length;
  state.commentsPerPage=1;
  const changed=(days=0)=>{
    item.fields['System.Rev']=++item.rev;
    item.fields['System.ChangedDate']=new Date(state.now.getTime()+days*1000).toISOString();
  };
  const places={
    'the description':(shown:boolean)=>{item.fields['System.Description']=shown?picture:'<p>Inspection</p>';},
    'a comment':(shown:boolean)=>{state.comments[1]!.text=shown?picture:'<p>Shelf 1</p>';},
  };
  return {photo,places,changed};
}

async function transferred(t:TestContext,place:'the description'|'a comment') {
  const f=await connectedSite(t),shelf=discussion(f);
  shelf.places[place](true);
  await transferProject(f,{files:true});
  const stored=async()=>Boolean((await f.db.pool.query(`SELECT FROM peer_sync_items r JOIN issue_attachments a ON a.id=r.local_id
    WHERE r.remote_id=$1 AND r.kind='attachment' AND a.issue_id IS NOT NULL`,[shelf.photo])).rowCount);
  assert.equal(await stored(),true);
  const withdrawn:string[]=[],withdraw=ProjectItemChanges.prototype.withdraw;
  t.mock.method(ProjectItemChanges.prototype,'withdraw',function (this:ProjectItemChanges,...args:Parameters<typeof withdraw>) {
    withdrawn.push(args[3].remote_id);
    return withdraw.apply(this,args);
  });
  // Called before every turn that goes on with the list of files still shown.
  const listing=(run:()=>void)=>{
    const advance=ProjectDetails.prototype.advance;
    t.mock.method(ProjectDetails.prototype,'advance',async function (this:ProjectDetails,...args:Parameters<typeof advance>) {
      const {rows:[row]}=await f.db.pool.query<{going:boolean}>(`SELECT kind='attachment' AND withdrawing AND cursor IS NOT NULL AS going
        FROM peer_project_detail_pages WHERE site_id=$1 ORDER BY binding_id,kind LIMIT 1`,[args[0].siteId]);
      if (row?.going) run();
      return advance.apply(this,args);
    });
  };
  return {...f,...shelf,stored,withdrawn,listing};
}

for (const place of ['the description','a comment'] as const) {
  test('a picture put back into '+place+' while the discussion is read stays in Taskcup',async t=>{
    const f=await transferred(t,place);
    f.places[place](false);
    f.changed();
    let returned=false;
    f.listing(()=>{
      if (returned) return;
      returned=true;
      f.places[place](true);
      f.changed(1);
    });
    await catchUp(f);
    assert.equal(returned,true,'the discussion was read in one turn');
    assert.deepEqual(f.withdrawn,[]);
    assert.equal(await f.stored(),true);
  });
  test('a picture that left '+place+' leaves Taskcup',async t=>{
    const f=await transferred(t,place);
    f.places[place](false);
    f.changed();
    await catchUp(f);
    assert.deepEqual(f.withdrawn,[f.photo]);
    assert.equal(await f.stored(),false);
  });
}

test('a picture stays while the source refuses the last look at the comment that showed it, and the issues after it go on',async t=>{
  const f=await transferred(t,'a comment');
  f.places['a comment'](false);
  f.changed();
  f.state.retryAfter='1';
  let refused=0;
  f.listing(()=>{f.state.refuse=path=>/\/comments\/101$/u.test(path) && Boolean(++refused);});
  const waits=setInterval(()=>{void f.db.pool.query(`UPDATE peer_project_passes SET ready_at=clock_timestamp() WHERE lease IS NULL
    AND EXISTS(SELECT FROM peer_project_detail_pages WHERE site_id=peer_project_passes.site_id)`).catch(()=>{});},50);
  t.after(()=>clearInterval(waits));
  await catchUp(f);
  assert.ok(refused>=2,'a refused look gets one more turn of its own');
  assert.deepEqual(f.withdrawn,[]);
  assert.equal(await f.stored(),true);
  const {rowCount}=await f.db.pool.query("SELECT FROM peer_project_detail_retries WHERE kind='attachment'");
  assert.equal(rowCount,1,'the files are looked at again later');
});
