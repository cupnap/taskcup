import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {test,type TestContext} from 'node:test';
import {AttachmentStorage} from '../src/modules/issues/attachment-storage';
import {SourceFailure,type SourceIssueIdentity,type SourceItem,type SourceProject} from '../src/modules/peer-sync/project-source';
import {created,passFixture} from './fixtures/project-sync-pass';
import {DetailedSource,elapse,recover,windows} from './fixtures/project-recovery';
import {github} from './fixtures/source-writeback';
import {until} from './fixtures/webhooks';

// What fails in Taskcup after the source has handed a file over.
type F=Awaited<ReturnType<typeof passFixture<DetailedSource>>>;
type Outage={failures:()=>Promise<number>;end:()=>Promise<unknown>};
async function refusingTable(f:F,code:string,deferred:boolean):Promise<Outage> {
  await f.db.pool.query(`CREATE SEQUENCE test_failures;
    CREATE FUNCTION test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      PERFORM nextval('test_failures');
      RAISE EXCEPTION 'storage of the test is down' USING ERRCODE='${code}';
    END $$;
    CREATE ${deferred?'CONSTRAINT ':''}TRIGGER test_fail AFTER INSERT ON issue_attachments ${deferred?'DEFERRABLE INITIALLY DEFERRED ':''}
      FOR EACH ROW WHEN (NEW.name='a.txt') EXECUTE FUNCTION test_fail()`);
  return {
    failures:async()=>(await f.db.pool.query('SELECT CASE WHEN is_called THEN last_value::int ELSE 0 END AS n FROM test_failures')).rows[0].n,
    end:()=>f.db.pool.query('DROP FUNCTION test_fail CASCADE'),
  };
}
const outages:Record<string,(t:TestContext,f:F)=>Promise<Outage>>={
  'the disk of the attachment storage':async t=>{
    // Files are stored in the order of the list, so the first call of each attempt is for a.txt.
    const real=AttachmentStorage.prototype.putSource;
    const names=new Set<string>();
    let failures=0;
    const mock=t.mock.method(AttachmentStorage.prototype,'putSource',async function(this:AttachmentStorage,...args:Parameters<typeof real>){
      if (names.size || failures && names.has(args[0])) return real.apply(this,args);
      names.add(args[0]);
      failures++;
      throw Object.assign(new Error('i/o error'),{code:'EIO'});
    });
    return {failures:async()=>failures,end:async()=>mock.mock.restore()};
  },
  'the record of the file':(_t,f)=>refusingTable(f,'XX000',false),
  'the commit, as when the process stops':(_t,f)=>refusingTable(f,'57P01',true),
};

for (const [title,begin] of Object.entries(outages)) for (const mode of ['the first transfer','recovery']) test('a failure of '+title+' during '+mode+' loses no file',async t=>{
  const ids=['a','b','c','d','e','f'];
  const source=new DetailedSource(1),base=source.issue;
  source.issue=n=>({...base(n),attachments:ids.length});
  source.details=async(_project,_issue,kind)=>({items:kind==='attachment' && source.ready?ids.map(id=>({id,kind,name:id+'.txt',mediaType:'text/plain',size:3,
    created,updated:created,author:null})):[],next:null});
  const f=await passFixture(t,source,{...github,provider:'redmine'});
  let outage:Outage;
  if (mode==='recovery') {
    await f.start();
    await f.idle();
    outage=await begin(t,f);
    await recover(f);
  } else {
    source.ready=true;
    outage=await begin(t,f);
    await f.start();
  }
  await until(async()=>await outage.failures()||undefined,'the file was not stored',20_000);
  await until(async()=>!(await f.passRow())?.lease||undefined,'the attempt did not end');
  await outage.end();
  await f.wake();
  await f.idle();
  await elapse(f,300,4);
  await windows(f,2);
  const {rows}=await f.db.pool.query('SELECT name FROM issue_attachments ORDER BY name');
  assert.deepEqual(rows.map(row=>row.name),ids.map(id=>id+'.txt'));
  assert.deepEqual((await f.status())!.problems.filter(p=>['retry','invalid-record'].includes(p.reason)),[],'the report still names a file that has arrived');
});

// The storage itself is out of service, or it refuses every file of the source.
const refusal=(code:string)=>Object.assign(new Error('storage'),{code});
const broken=(code:string)=>(t:TestContext)=>t.mock.method(AttachmentStorage.prototype,'putSource',async()=>{throw refusal(code);});
const failures:[string,boolean,(t:TestContext,f:F)=>Promise<unknown>|unknown][]=[
  ...['ENOSPC','EDQUOT','EROFS','EIO','EACCES'].map((code):(typeof failures)[number]=>[code,true,broken(code)]),
  ['EFBIG',false,broken('EFBIG')],
  ['an error without a code',false,t=>t.mock.method(AttachmentStorage.prototype,'putSource',async()=>{throw new Error('storage');})],
  ['a broken table',false,(_t,f)=>refusingTable(f,'XX000',false)],
];
class Files extends DetailedSource {
  downloads=0;
  override async details(_p:SourceProject,issue:SourceIssueIdentity,kind:SourceItem['kind']) {
    this.calls.push({operation:kind+':'+issue.id,cursor:null});
    return {items:kind==='attachment' && this.ready?[{id:'f'+issue.id,kind:'attachment' as const,name:'a.txt',mediaType:'text/plain',size:3,
      created,updated:created,author:null}]:[],next:null};
  }
  override async attachment() {
    this.downloads++;
    this.calls.push({operation:'download',cursor:null});
    return Readable.from([Buffer.from('abc')]);
  }
}
async function filed(t:TestContext,count:number,provider='gitlab') {
  const source=new Files(count,50),base=source.issue;
  source.issue=n=>({...base(n),attachments:1});
  source.ready=true;
  const f=await passFixture(t,source,...provider.startsWith('jira-')?[]:[{...github,provider}]);
  return {source,f};
}
for (const provider of ['gitlab','jira-cloud']) for (const [title,whole,begin] of failures)
  test('the changes of a '+provider+' source are polled as usual while the storage fails with '+title,async t=>{
    const {source,f}=await filed(t,12,provider);
    await begin(t,f);
    await f.start();
    await f.idle();
    const first=source.downloads;
    assert.ok(whole?first===1:first===12,'files were downloaded '+first+' times');
    let polls=0;
    for (let turn=0;turn<8;turn++) {
      source.calls=[];
      await elapse(f,0.5);
      const asked=source.calls.map(call=>call.operation);
      if (provider!=='jira-cloud') assert.equal(asked[0],'changes','downloads went before the poll: '+asked.join(' '));
      polls+=asked.filter(operation=>operation==='changes').length;
    }
    assert.equal(polls,8);
    const again=source.downloads-first;
    assert.ok(again<=(whole?4:36),'files were downloaded again '+again+' times in four minutes');
  });

for (const provider of ['gitlab','jira-cloud']) test('files of a '+provider+' source arrive after the storage is back, and each outage starts with a short pause',async t=>{
  const {source,f}=await filed(t,6,provider);
  const storage=broken('ENOSPC')(t);
  await f.start();
  await f.idle();
  await elapse(f,0.5,4);
  storage.mock.restore();
  await elapse(f,30,3);
  assert.equal((await f.db.pool.query('SELECT FROM issue_attachments')).rowCount,6);
  assert.deepEqual((await f.status())!.problems.filter(p=>p.reason==='retry'),[]);
  assert.deepEqual((await f.db.pool.query('SELECT storage_failures,storage_retry_at FROM peer_project_passes')).rows,[{storage_failures:0,storage_retry_at:null}]);
  assert.equal(source.downloads<=6+4,true);
});

test('a file the storage never takes stays in the report and is tried ever less often',async t=>{
  const {source,f}=await filed(t,1);
  broken('EFBIG')(t);
  await f.start();
  await f.idle();
  await elapse(f,60,24);
  assert.ok(source.downloads>=4 && source.downloads<=16,'the file was downloaded '+source.downloads+' times in a day');
  assert.deepEqual((await f.status())!.problems.filter(p=>p.reason!=='missing-priority'),[{reason:'retry',count:1}]);
});

test('files the storage could not take hold the connection until it is removed by force',async t=>{
  const {f}=await filed(t,3);
  broken('ENOSPC')(t);
  await f.start();
  await f.idle();
  const site='/projects/'+f.main.id+'/peer-sites/'+f.site.id;
  const {pending}=await (await f.request(f.admin,site+'/removal')).json() as {pending:object};
  assert.deepEqual(pending,{relations:0,files:3,details:0,history:0});
  const {rows:[{version}]}=await f.db.pool.query('SELECT version FROM peer_sites WHERE id=$1',[f.site.id]);
  assert.equal((await f.request(f.admin,site+'?version='+version,'DELETE')).status,409);
});

test('a disk too full for one file keeps the smaller files coming',async t=>{
  const {f}=await filed(t,4);
  const real=AttachmentStorage.prototype.putSource;
  let big:string|undefined;
  t.mock.method(AttachmentStorage.prototype,'putSource',async function(this:AttachmentStorage,...args:Parameters<typeof real>){
    big??=args[0];
    if (args[0]===big) throw refusal('ENOSPC');
    return real.apply(this,args);
  });
  await f.start();
  await f.idle();
  await elapse(f,0.5,4);
  assert.ok((await f.db.pool.query('SELECT FROM issue_attachments')).rowCount!>=3);
});

test('a page a jira-cloud source answered wrongly stays in the report after its other details arrive',async t=>{
  const {source,f}=await filed(t,1,'jira-cloud');
  const read=source.details.bind(source),base=source.issue;
  source.issue=n=>({...base(n),comments:1,worklogs:1});
  let previewed=false;
  source.details=async(project,issue,kind)=>{
    if (kind==='comment' && previewed) throw new SourceFailure('invalid-response');
    previewed||=kind==='comment';
    return read(project,issue,kind);
  };
  await f.start();
  await f.idle();
  assert.ok(source.calls.at(-2)?.operation.startsWith('worklog:'),source.calls.map(call=>call.operation).join(' '));
  assert.deepEqual((await f.status())!.problems.filter(p=>p.reason==='invalid-response'),[{reason:'invalid-response',count:1}]);
});
