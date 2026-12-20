import assert from 'node:assert/strict';
import {test} from 'node:test';
import {documentToMarkdown,type RichDocument} from '@taskcup/shared';
import {SourceFailure,type SourceDescription,type SourceIssueIdentity,type SourcePatch,type SourceProject,type SourceText} from '../src/modules/peer-sync/project-source';
import {convertAsanaText} from '../src/modules/peer-sync/providers/asana-html';
import {asanaNotes} from '../src/modules/peer-sync/providers/asana-rich-text';
import {convertAzureHtml} from '../src/modules/peer-sync/providers/azure-devops-html';
import {azureDescription} from '../src/modules/peer-sync/providers/azure-devops-writeback';
import {githubText} from '../src/modules/peer-sync/providers/github-text';
import {plainText} from '../src/modules/peer-sync/providers/monday-values';
import {mondayLongText} from '../src/modules/peer-sync/providers/monday-writeback';
import {sourceMarkdown,writeRefused} from '../src/modules/peer-sync/providers/writeback-text';
import {wakeOpenedIssues} from '../src/modules/peer-sync/project-direction';
import {PeerSyncStore} from '../src/modules/peer-sync/sync-store';
import {gate} from './fixtures/peer-sync-sites';
import {github,twoWay,WritingSource} from './fixtures/source-writeback';
import {passFixture} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';
import {response} from './issues-fixture';

type TwoWay=Awaited<ReturnType<typeof twoWay>>;

async function closing(f:TwoWay) {
  const {projectId}=(await f.status())!;
  const {rows:[level]}=await f.db.pool.query<{id:string}>(
    "INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Закрытая приёмка',ARRAY['authenticated','role:admin']) RETURNING id",[projectId]);
  const security=async(levelId:string|null)=>{
    const res=await f.request(f.admin,'/issues/SHOP-1/security','PUT',{levelId});
    assert.ok(res.ok,await res.text());
  };
  return {close:()=>security(level!.id),open:()=>security(null)};
}

async function editBoth(f:TwoWay,title:string,description:string) {
  const {descriptionVersion}=await (await f.request(f.admin,'/issues/SHOP-1')).json() as {descriptionVersion:number};
  await f.patch('/issues/SHOP-1',{title,description,descriptionVersion});
}

const fieldsOf=(patches:SourcePatch[])=>patches.map(patch=>(['title','description','dueDate'] as const).filter(field=>patch[field]!==undefined));
const turns=async(f:TwoWay)=>(await f.db.pool.query<{turns:number}>(`SELECT b.sync_revision::int AS turns FROM peer_sync_bindings b
  JOIN issues i ON i.id=b.issue_id JOIN peer_project_passes p ON p.site_id=b.site_id WHERE p.source_site_id=$1 AND i.number=1`,[f.site.id])).rows[0]!.turns;
const parked=(f:TwoWay)=>until(async()=>(await f.issueRow()).parked||undefined,'the binding was not set aside',20_000);

// The source refuses a combined write without naming a field, so each field follows in a request of its own.
for (const moment of ['during the refused request','after the first field was taken'] as const) {
  test('an issue closed '+moment+' sends nothing more, and the rest follows once it is open again',async t=>{
    const f=await twoWay(t),{close,open}=await closing(f);
    const write=f.source.writeBack.bind(f.source);
    let sentBefore=-1;
    f.source.writeBack=async(project,identity,patch)=>{
      const combined=Boolean(patch.title && patch.description);
      if (!combined) await write(project,identity,patch);
      if (sentBefore<0 && combined===(moment==='during the refused request')) {
        await close();
        sentBefore=f.source.patches.length;
      }
      if (combined) throw new SourceFailure('invalid-response',undefined,'rejected');
    };
    await editBoth(f,'Вскрыта пломба','Виновен Петров');
    await until(()=>sentBefore>=0||undefined,'the issue was not closed',20_000);
    await parked(f);
    assert.deepEqual(fieldsOf(f.source.patches.slice(sentBefore)),[],'fields sent after the issue was closed');
    assert.equal(await f.reported(),false,'a closed issue is not a failed write');
    await open();
    await until(()=>f.source.patches.some(patch=>patch.description)||undefined,'the rest of the edit was not sent after opening',20_000);
    await until(async()=>{const row=await f.issueRow();return row.parked && row.state==='synced'||undefined;},'the edit did not settle',20_000);
    assert.equal(f.source.patches.filter(patch=>patch.title==='Вскрыта пломба').length,1,'the title is sent once');
    assert.deepEqual(await f.conflicts(),[]);
  });
}

test('an edit made while the issue is closed reaches the source once it is open again',async t=>{
  const f=await twoWay(t),{close,open}=await closing(f);
  await close();
  const before=await turns(f);
  await f.patch('/issues/SHOP-1',{title:'Правка закрытой приёмки'});
  await until(async()=>await turns(f)>before||undefined,'the edit did not wake the binding',20_000);
  await parked(f);
  await f.idle();
  assert.deepEqual(f.source.patches,[]);
  await open();
  await until(()=>f.source.patches.some(patch=>patch.title==='Правка закрытой приёмки')||undefined,'the edit was not sent after opening',20_000);
  await until(async()=>{const row=await f.issueRow();return row.parked && row.state==='synced'||undefined;},'the edit did not settle',20_000);
});

// Stops the worker between the statement that decides when a row is due and its commit, for as long as the test needs.
async function hold(f:TwoWay,table:'peer_project_passes'|'peer_sync_bindings',when:string) {
  await f.db.pool.query(`CREATE FUNCTION test_hold() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      PERFORM pg_advisory_xact_lock(4711);
      RETURN NULL;
    END $$;
    CREATE TRIGGER test_hold AFTER UPDATE ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION test_hold()`);
  const client=await f.db.pool.connect();
  await client.query('SELECT pg_advisory_lock(4711)');
  return {
    reached:()=>until(async()=>(await f.db.pool.query(`SELECT FROM pg_locks WHERE locktype='advisory' AND objid=4711 AND NOT granted
      AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`)).rowCount||undefined,'the worker did not reach the held row',35_000),
    release:async()=>{
      await client.query('SELECT pg_advisory_unlock(4711)');
      client.release();
      await f.db.pool.query('DROP FUNCTION test_hold CASCADE');
    },
  };
}
const sentTitle=(f:TwoWay,title:string)=>until(()=>f.source.patches.some(patch=>patch.title===title)||undefined,
  'the edit waits for the next poll of the source',10_000);
// A wake-up either finishes or waits for the held row: what it has seen by then decides the outcome.
async function past(f:TwoWay,wake:Promise<void>) {
  let finished=false;
  void wake.then(()=>{finished=true;});
  await until(async()=>finished || (await f.db.pool.query(`SELECT FROM pg_stat_activity WHERE datname=current_database()
    AND wait_event_type='Lock' AND wait_event<>'advisory'`)).rowCount||undefined,'the wake-up did not reach the held row',20_000);
}
// Opens the issue without an event. The test delivers the wake-up itself, at the moment it is about.
const opened=async(f:TwoWay)=>{
  await f.db.pool.query('UPDATE issues SET security_level_id=NULL WHERE number=1 AND id IN (SELECT issue_id FROM peer_sync_bindings)');
  const {projectId}=(await f.status())!;
  return ()=>wakeOpenedIssues(f.db,projectId);
};
const distantAudit=(f:TwoWay)=>f.db.pool.query("UPDATE peer_project_passes SET next_audience_at=now()+interval '1 hour'");

for (const reason of ['an edit','the opening of an edited issue'] as const) test(reason+' at the moment the pass goes idle is sent at once',async t=>{
  const f=await twoWay(t),{close}=await closing(f),title='Сверено в последнюю секунду';
  await distantAudit(f);
  let wake:()=>Promise<void>;
  if (reason==='an edit') {
    // The event of the edit has been delivered, and its subscriber has not touched the queue yet.
    const entered=gate(),proceed=gate(),done=gate();
    const subscriber=t.mock.method(PeerSyncStore.prototype,'evaluateRules',async()=>{entered.resolve();await proceed.promise;});
    await f.patch('/issues/SHOP-1',{title});
    await entered.promise;
    subscriber.mock.restore();
    wake=async()=>{
      const before=await turns(f);
      proceed.resolve();
      await until(async()=>await turns(f)>before||undefined,'the edit did not reach the queue');
      // The pass is looked up right after the binding.
      setTimeout(done.resolve,500);
      await done.promise;
    };
  } else {
    await close();
    await f.patch('/issues/SHOP-1',{title});
    await until(async()=>(await f.db.pool.query("SELECT FROM peer_sync_bindings WHERE sync_ready_at='9999-12-31Z'")).rowCount||undefined,'the edit was not set aside',20_000);
    wake=await opened(f);
  }
  if (reason!=='an edit') await f.idle();
  const idle=await hold(f,'peer_project_passes',"NEW.lease IS NULL AND NEW.ready_at>clock_timestamp()+interval '5 seconds'");
  try {
    await f.wake();
    await idle.reached();
    await past(f,wake());
  } finally {await idle.release();}
  await sentTitle(f,title);
});

test('an issue opened while its edit is being set aside is sent all the same',async t=>{
  const f=await twoWay(t),{close}=await closing(f),title='Сверено за закрытой дверью';
  await close();
  const aside=await hold(f,'peer_sync_bindings',"NEW.sync_ready_at='9999-12-31Z'");
  try {
    await f.patch('/issues/SHOP-1',{title});
    await aside.reached();
    await past(f,(await opened(f))());
  } finally {await aside.release();}
  await sentTitle(f,title);
});

// The first title lands without an acknowledgement while the user types the second one, and the request with the second fails.
test('a newer edit survives a lost acknowledgement followed by an outage',async t=>{
  let attempt=0,retype:(()=>Promise<void>)|undefined;
  class Lossy extends WritingSource {
    override async writeBack(project:SourceProject,issue:SourceIssueIdentity,patch:SourcePatch) {
      attempt++;
      if (attempt===1) {
        await retype!();
        await new Promise(resolve=>setTimeout(resolve,50));
        await super.writeBack(project,issue,patch);
      }
      if (attempt<3) throw new SourceFailure('retry');
      await super.writeBack(project,issue,patch);
    }
  }
  const source=new Lossy(1);
  const f=await passFixture(t,source,github);
  await f.start();await f.idle();
  await f.control('enable-writeback');
  const rename=async(title:string)=>assert.equal((await f.request(f.admin,'/issues/SHOP-1','PATCH',{title})).status,200);
  retype=()=>rename('Сверено вторым кладовщиком');
  await rename('Сверено первым кладовщиком');
  await until(async()=>attempt>=2 && (await f.db.pool.query(`SELECT FROM peer_sync_bindings b JOIN peer_project_passes p ON p.site_id=b.site_id
    WHERE p.source_site_id=$1 AND b.sync_ready_at='infinity'`,[f.site.id])).rowCount||undefined,'the edit did not settle',30_000);
  assert.equal((await f.rows())[0]!.title,'Сверено вторым кладовщиком');
  assert.equal(source.issue(1).title,'Сверено вторым кладовщиком');
});

async function written(f:TwoWay) {
  const base=process.env.APP_ORIGIN??'http://localhost:5173';
  const title='Сверить '+base+'/browse/SHOP-2',description='Доска '+base+'/projects/SHOP/board';
  await editBoth(f,title,description);
  await until(async()=>f.source.patches.length>0 && (await f.issueRow()).parked||undefined,'the edit was not written',20_000);
  await f.idle();
  const {title:kept,description:text}=await f.issueRow();
  assert.deepEqual([kept,text],[title,description]);
  const copy=f.source.issue(1);
  assert.deepEqual([copy.title,copy.description.text],['Сверить SHOP-2','Доска …']);
  return {title,description};
}

async function sourceLabel(f:TwoWay,label:string,change:object={}) {
  const issue=f.source.issue;
  f.source.issue=number=>({...issue(number),...number===1&&{labels:[label],updated:new Date().toISOString(),...change}});
  f.source.changeItems=[f.source.issue(1)];
  await f.wake();
  await until(async()=>(await f.db.pool.query('SELECT FROM issues WHERE labels=ARRAY[$1]::text[]',[label])).rowCount||undefined,'the source label did not arrive',20_000);
  // The label is stored before the turn ends, and a turn at its end would pass by the next wake-up.
  await f.idle();
}

// The source holds a copy without Taskcup addresses. Once edits stop flowing there, that copy is not a source edit.
for (const [name,stop] of Object.entries<(f:TwoWay)=>Promise<unknown>>({
  'writing to the source is turned off':f=>f.control('disable-writeback'),
  'the transfer is paused and resumed one-way':async f=>{
    await f.control('pause');
    await f.control('disable-writeback');
    await f.control('resume');
  },
  'the transfer is disconnected and resumed':async f=>{
    await f.control('force-disconnect');
    await f.control('resume');
  },
})) {
  test('links in a written title and description survive source edits of other fields after '+name,async t=>{
    const f=await twoWay(t,2);
    const {title,description}=await written(f);
    await stop(f);
    await f.idle();
    for (const label of ['срочно','хрупкое']) {
      await sourceLabel(f,label);
      const row=await f.issueRow();
      assert.deepEqual([row.title,row.description],[title,description],'after the label '+label);
      assert.equal(row.state,'synced');
    }
    await sourceLabel(f,'новое',{title:'Новое имя в источнике'});
    const renamed=await f.issueRow();
    assert.deepEqual([renamed.title,renamed.description],['Новое имя в источнике',description],'a source edit of the title itself still arrives');
    const sent=f.source.patches.length;
    await f.control('enable-writeback');
    await until(async()=>(await f.issueRow()).parked||undefined,'the two-way pass did not settle',20_000);
    await f.idle();
    assert.equal(f.source.patches.length,sent,'turning writes on again sends nothing the source already has');
  });
}

class DueSource extends WritingSource {
  override capabilities:WritingSource['capabilities']={changes:'cursor',webhooks:false,writeBack:'source',writableFields:['title','description','dueDate']};
  due:string|null='2026-12-20';
  hidden=false;
  sent:(string|null)[]=[];
  constructor(count:number) {
    super(count);
    const issue=this.issue;
    this.issue=number=>({...issue(number),dueDate:this.hidden?null:this.due,...this.hidden&&{privateValues:['dueDate' as const]}});
  }
  override async writeBack(project:SourceProject,issue:SourceIssueIdentity,patch:SourcePatch) {
    if (patch.dueDate!==undefined) {
      if (this.hidden) throw writeRefused('dueDate:private-field');
      this.sent.push(patch.dueDate);
      this.due=patch.dueDate;
    }
    await super.writeBack(project,issue,patch);
  }
}

test('a due date the source made private and public again replaces the date set in Taskcup meanwhile',async t=>{
  const source=new DueSource(1);
  const f=await passFixture(t,source,github);
  await f.start();await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  const row=async()=>(await f.db.pool.query<{due:string|null;state:string;parked:boolean}>(`SELECT i.due_date::text AS due,b.state,b.sync_ready_at='infinity' AS parked
    FROM issues i JOIN peer_sync_bindings b ON b.issue_id=i.id JOIN peer_project_passes p ON p.site_id=b.site_id WHERE p.source_site_id=$1`,[f.site.id])).rows[0]!;
  const reread=async()=>{
    source.changeItems=[source.issue(1)];
    await f.wake();
  };
  const conflictReported=async()=>(await f.db.pool.query(`SELECT FROM peer_project_reports r JOIN peer_project_passes p ON p.site_id=r.site_id
    WHERE p.source_site_id=$1 AND r.reason='replaced-edit' AND r.warning_codes=ARRAY['dueDate:private-field']`,[f.site.id])).rowCount===1;
  source.hidden=true;
  await reread();
  await until(async()=>(await row()).due===null||undefined,'the private date was not withdrawn',20_000);
  await f.idle();
  await response(await f.request(f.admin,'/issues/SHOP-1','PATCH',{dueDate:'2027-01-15'}),200);
  await until(async()=>{const now=await row();return now.due==='2027-01-15' && now.state==='field-conflict' && now.parked||undefined;},'the date was not refused',20_000);
  source.hidden=false;
  await reread();
  await until(async()=>{const now=await row();return now.state==='synced' && now.parked||undefined;},'the date did not settle',20_000);
  assert.deepEqual(source.sent,[],'the Taskcup date must not replace the source date');
  assert.equal((await row()).due,'2026-12-20');
  assert.ok(await conflictReported(),'the report names the replaced date');
});

const settledWith=(f:TwoWay,done:()=>boolean|Promise<boolean>,message:string)=>until(async()=>{
  const row=await f.issueRow();
  return row.parked && row.state==='synced' && await done()||undefined;
},message,20_000);
const pause=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
const markdownOf=async(f:TwoWay)=>{
  const {document}=(await f.db.pool.query<{document:RichDocument}>(`SELECT i.description_doc AS document FROM issues i JOIN peer_sync_bindings b ON b.issue_id=i.id
    JOIN peer_project_passes p ON p.site_id=b.site_id WHERE p.source_site_id=$1 AND i.number=1`,[f.site.id])).rows[0]!;
  return documentToMarkdown(document).trim();
};

async function twoWayDue(t:Parameters<typeof twoWay>[0]) {
  const f=await twoWay(t);
  const due=new DueSource(1);
  const write=f.source.writeBack.bind(f.source),issue=f.source.issue;
  f.source.capabilities=due.capabilities;
  f.source.issue=number=>({...issue(number),dueDate:due.due});
  f.source.writeBack=async(project,identity,patch)=>{
    await write(project,identity,patch);
    if (patch.dueDate!==undefined) due.due=patch.dueDate;
  };
  await sourceLabel(f,'приёмка');
  f.source.changeItems=[];
  await f.idle();
  const dueDate=async()=>(await f.db.pool.query<{due:string|null}>(`SELECT i.due_date::text AS due FROM issues i JOIN peer_sync_bindings b ON b.issue_id=i.id
    JOIN peer_project_passes p ON p.site_id=b.site_id WHERE p.source_site_id=$1`,[f.site.id])).rows[0]!.due;
  return {...f,dueDate,sourceDue:()=>due.due};
}

// Each edit reaches the source, its reply is lost, and the user takes the edit back before the next turn.
type Undo={edit:(f:TwoWayDue)=>Promise<void>;undo:(f:TwoWayDue)=>Promise<void>;sides:(f:TwoWayDue)=>Promise<unknown[]>;original:unknown};
type TwoWayDue=Awaited<ReturnType<typeof twoWayDue>>;
const undone:Record<string,Undo>={
  title:{edit:f=>f.patch('/issues/SHOP-1',{title:'Вскрыта пломба'}),undo:f=>f.patch('/issues/SHOP-1',{title:'Поставка 1'}),
    sides:async f=>[(await f.issueRow()).title,f.source.issue(1).title],original:'Поставка 1'},
  description:{edit:f=>f.describe('Виновен Петров'),undo:f=>f.describe('Сверить накладные склада'),
    sides:async f=>[await markdownOf(f),f.source.issue(1).description.text.trim()],original:'Сверить накладные склада'},
  'description formatting':{edit:f=>f.describe('Сверить **накладные** склада'),undo:f=>f.describe('Сверить накладные склада'),
    sides:async f=>[await markdownOf(f),f.source.issue(1).description.text.trim()],original:'Сверить накладные склада'},
  'due date':{edit:f=>f.patch('/issues/SHOP-1',{dueDate:'2027-01-15'}),undo:f=>f.patch('/issues/SHOP-1',{dueDate:'2026-12-20'}),
    sides:async f=>[await f.dueDate(),f.sourceDue()],original:'2026-12-20'},
};

async function loseReply(f:TwoWayDue,{edit,undo}:Undo,meanwhile:()=>void=()=>{}) {
  await f.describe('Сверить накладные склада');
  await settledWith(f,()=>f.source.patches.length===1,'the first description did not settle');
  await f.idle();
  const write=f.source.writeBack;
  let lost=false;
  f.source.writeBack=async(project,identity,patch)=>{
    await write.call(f.source,project,identity,patch);
    if (lost) return;
    lost=true;
    await undo(f);
    meanwhile();
    throw new SourceFailure('retry');
  };
  await edit(f);
  await until(()=>lost||undefined,'the edit was not sent',20_000);
}

for (const [field,undo] of Object.entries(undone)) {
  test('taking back an edit of the '+field+' whose reply was lost restores the source, and the edit does not return',async t=>{
    const f=await twoWayDue(t);
    await loseReply(f,undo);
    await settledWith(f,()=>true,'the undo did not settle');
    await f.idle();
    assert.deepEqual(await undo.sides(f),[undo.original,undo.original]);
    await sourceLabel(f,'срочно');
    await f.idle();
    assert.deepEqual(await undo.sides(f),[undo.original,undo.original],'after a source edit of another field');
    assert.deepEqual(await f.conflicts(),[]);
    assert.equal(f.source.patches.length,3,'the first description, the edit and its undo');
  });
}

test('a title taken back while its request is under way is restored in the source',async t=>{
  const f=await twoWay(t);
  const write=f.source.writeBack.bind(f.source);
  f.source.writeBack=async(project,identity,patch)=>{
    await write(project,identity,patch);
    if (f.source.patches.length===1) await f.patch('/issues/SHOP-1',{title:'Поставка 1'});
  };
  await f.patch('/issues/SHOP-1',{title:'Вскрыта пломба'});
  await settledWith(f,()=>f.source.patches.length>0,'the undo did not settle');
  await f.idle();
  assert.equal(f.source.issue(1).title,'Поставка 1');
  await sourceLabel(f,'срочно');
  assert.equal((await f.issueRow()).title,'Поставка 1');
});

test('a written title is restored in the source when it is taken back with an edit the source cannot receive',async t=>{
  const f=await twoWay(t);
  await f.patch('/issues/SHOP-1',{title:'Вскрыта пломба',labels:['местная']});
  await until(async()=>{const row=await f.issueRow();return f.source.patches.length===1 && row.parked && row.state==='field-conflict'||undefined;},
    'the title was not written',20_000);
  await f.idle();
  await f.patch('/issues/SHOP-1',{title:'Поставка 1',labels:[]});
  await settledWith(f,()=>true,'the undo did not settle');
  assert.equal(f.source.issue(1).title,'Поставка 1');
  await sourceLabel(f,'срочно');
  assert.equal((await f.issueRow()).title,'Поставка 1');
});

test('an edit made while the source issue was gone is sent once the issue is back',async t=>{
  const f=await twoWay(t);
  const read=f.source.readIssue.bind(f.source);
  let gone=true;
  f.source.readIssue=async(project,identity)=>{
    if (gone) throw new SourceFailure('unavailable');
    return read(project,identity);
  };
  await f.patch('/issues/SHOP-1',{title:'Вскрыта пломба'});
  await until(async()=>{const row=await f.issueRow();return row.parked && row.state==='remote-unavailable'||undefined;},'the gone issue was not set aside',20_000);
  gone=false;
  f.source.changeItems=[f.source.issue(1)];
  await f.wake();
  await settledWith(f,()=>f.source.issue(1).title==='Вскрыта пломба','the edit was not sent after the issue came back');
});

// The source delivers the issue in its list of changes while its single read still fails.
for (const stopped of [false,true]) {
  test('a taken back title does not return with a source edit read before the undo is sent'+(stopped?' once writing is turned off':''),async t=>{
    const f=await twoWayDue(t);
    const read=f.source.readIssue.bind(f.source);
    let offline=false;
    f.source.readIssue=async(project,identity)=>{
      if (offline) throw new SourceFailure('retry');
      return read(project,identity);
    };
    await loseReply(f,undone.title!,()=>{offline=true;});
    if (stopped) await until(()=>f.control('disable-writeback').catch((error:Error)=>{
      if (!error.message.includes('PROJECT_WRITEBACK_IN_FLIGHT')) throw error;
    }),'writing was not turned off',20_000);
    const issue=f.source.issue,calls=f.source.calls.filter(call=>call.operation==='changes').length;
    f.source.issue=number=>({...issue(number),labels:['срочно'],updated:new Date().toISOString()});
    f.source.changeItems=[f.source.issue(1)];
    await until(async()=>{
      await f.wake();
      return f.source.calls.filter(call=>call.operation==='changes').length>calls+1||undefined;
    },'the source edit was not read',20_000);
    assert.equal((await f.issueRow()).title,'Поставка 1');
    offline=false;
    if (stopped) {
      assert.equal((await f.issueRow()).state,'synced');
      await f.control('enable-writeback');
    }
    await settledWith(f,()=>f.source.issue(1).title==='Поставка 1','the undo did not reach the source');
    assert.equal((await f.issueRow()).title,'Поставка 1');
    assert.equal((await f.db.pool.query("SELECT FROM issues WHERE labels=ARRAY['срочно']")).rowCount,1);
  });
}

test('an undo waits while the source fails, parks when the issue is gone and is sent once the issue is back',async t=>{
  const f=await twoWayDue(t);
  const read=f.source.readIssue.bind(f.source);
  let failure:'retry'|'unavailable'|undefined,reads=0;
  f.source.readIssue=async(project,identity)=>{
    reads++;
    if (failure) throw new SourceFailure(failure);
    return read(project,identity);
  };
  await loseReply(f,undone.title!,()=>{failure='retry';reads=0;});
  await pause(5000);
  assert.ok(reads>=2 && reads<=4,'reads during five seconds of failures: '+reads);
  failure='unavailable';
  await until(async()=>{const row=await f.issueRow();return row.parked && row.state==='remote-unavailable'||undefined;},'the gone issue was not set aside',30_000);
  const before=reads;
  await f.wake();await pause(2000);
  assert.equal(reads,before,'a gone issue is not read again');
  failure=undefined;
  f.source.changeItems=[f.source.issue(1)];
  await f.wake();
  await settledWith(f,()=>f.source.issue(1).title==='Поставка 1','the undo was not sent after the issue came back');
  assert.equal((await f.issueRow()).title,'Поставка 1');
});

test('an undo the source refuses for good is reported once and not repeated',async t=>{
  const f=await twoWayDue(t);
  await loseReply(f,undone.title!,()=>{f.source.failWrite=()=>writeRefused('title:read-only');});
  await until(async()=>{const row=await f.issueRow();return row.parked && row.state==='field-conflict'||undefined;},'the refusal was not settled',20_000);
  assert.ok(await f.reported());
  const writes=f.source.writes;
  f.source.changeItems=[f.source.issue(1)];
  for (let turn=0;turn<3;turn++) {await f.wake();await f.idle();}
  assert.ok(f.source.writes<=writes+1,'writes after the refusal: '+(f.source.writes-writes));
  assert.equal((await f.issueRow()).title,'Поставка 1','the taken back title does not return');
});

const context={projectKey:'SHOP',baseUrl:'https://source.example'};
const markups:Record<string,{write:(description:SourceDescription)=>string;read:(raw:string)=>SourceText;normalize:(raw:string)=>string;sends:number}>={
  Markdown:{write:sourceMarkdown,read:githubText,normalize:raw=>raw.replaceAll('**','__')+'\n',sends:1},
  'Asana HTML':{write:asanaNotes,read:raw=>{const {people:_people,...text}=convertAsanaText(raw,null,context);return text;},
    normalize:raw=>raw.replaceAll('strong>','b>'),sends:1},
  'Azure DevOps HTML':{write:description=>azureDescription(description,context.baseUrl),read:raw=>convertAzureHtml(raw,context),
    normalize:raw=>'<div>'+raw+'</div>',sends:1},
  // Plain text shows no trace of a formatting edit, so one more request is the only way to be sure.
  'plain text':{write:description=>mondayLongText(description)?.text??'',read:plainText,normalize:raw=>raw+' ',sends:2},
};
const formatting=[['bold','Сверить накладные склада','Сверить **накладные** склада'],
  ['the address of a link','Смотри [акт](https://docs.example/a)','Смотри [акт](https://docs.example/b)']] as const;

async function markupSource(t:Parameters<typeof twoWay>[0],markup:typeof markups[string],first:string) {
  const f=await twoWay(t);
  const issue=f.source.issue,state={raw:undefined as string|undefined,requests:0,delivered:[] as string[],fail:undefined as 'lost request'|'lost reply'|undefined};
  f.source.issue=number=>({...issue(number),...state.raw!==undefined&&{description:markup.read(state.raw)}});
  f.source.writeBack=async(_project,identity,patch)=>{
    state.requests++;
    const failure=state.fail;
    state.fail=undefined;
    if (failure==='lost request') throw new SourceFailure('retry');
    state.raw=markup.normalize(markup.write(patch.description!));
    state.delivered.push(state.raw);
    f.source.remote.set(identity.id,{updated:new Date().toISOString()});
    if (failure) throw new SourceFailure('retry');
  };
  await f.describe(first);
  await settledWith(f,()=>state.delivered.length===1,'the first description did not settle');
  await f.idle();
  return {...f,state};
}

for (const [name,markup] of Object.entries(markups)) for (const [change,first,second] of formatting) {
  test(name+': an edit of '+change+' whose request did not arrive is sent again',async t=>{
    const f=await markupSource(t,markup,first);
    f.state.fail='lost request';
    await f.describe(second);
    await settledWith(f,()=>f.state.requests>=2,'the edit did not settle');
    await f.idle();
    assert.deepEqual([f.state.requests,f.state.delivered.length],[3,2]);
    assert.deepEqual([await markdownOf(f),await f.conflicts(),await f.reported()],[second,[],false]);
  });

  test(name+': an edit of '+change+' that arrived without a reply settles without a conflict',async t=>{
    const f=await markupSource(t,markup,first);
    f.state.fail='lost reply';
    await f.describe(second);
    await settledWith(f,()=>f.state.requests>=2,'the edit did not settle');
    await sourceLabel(f,'срочно');
    await f.idle();
    assert.deepEqual([await markdownOf(f),(await f.issueRow()).state,await f.conflicts(),await f.reported()],[second,'synced',[],false]);
    assert.equal(f.state.requests,1+markup.sends,'requests for both edits');
  });
}
