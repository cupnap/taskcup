import {test} from 'node:test';
import assert from 'node:assert/strict';
import {created,passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';
import {response} from './issues-fixture';
import {DiagnosticTelemetry} from '../src/core/diagnostics/telemetry';
import type {ProjectSyncReportPage} from '@taskcup/shared';
import {detailPage} from '../src/modules/peer-sync/providers/jira-project-details';
import type {PeerTransport} from '../src/modules/peer-sync/remote-transport';
import {upload} from './fixtures/project-source-jira';
import type {SourceIssueIdentity,SourceProject,SourceItem} from '../src/modules/peer-sync/project-source';

const stamp={author:null,created,updated:created};
for (const kind of ['issue','comment','worklog','attachment','history'] as const) {
  test('a rejected '+kind+' record rolls back alone and both neighbours commit',async t=>{
    const source=Object.assign(new PassSource(3,3),{history:async()=>({next:null,items:kind==='history'?
      ['left','reject','right'].map(id=>({id,issueId:sourceIssue(1).id,author:null,created,changes:[{field:'title',from:null,to:id}]})):[]})});
    const rows=['left','reject','right'];
    if (kind==='issue') source.issue=n=>({...sourceIssue(n),title:rows[n-1]!});
    else if (kind!=='history') {
      const details:SourceItem[]=rows.map(id=>{
        const body={text:id,warnings:[]};
        if (kind==='comment') return {...stamp,id,kind,body,restricted:false};
        if (kind==='worklog') return {...stamp,id,kind,body,restricted:false,started:created,seconds:90};
        return {...stamp,id,kind,name:id,size:3,mediaType:'text/plain'};
      });
      source.withDetails=true;
      source.detailsByKind[kind]=details;
      source.details=async(_project,_issue,which)=>({items:which===kind?details:[],next:null});
    }
    const f=await passFixture(t,source);
    const [table,field]={
      issue:['issues','title'],comment:['issue_comments','body'],worklog:['worklog_entries','comment'],
      attachment:['issue_attachments','name'],history:['peer_project_history_stage','after_value'],
    }[kind];
    await f.db.pool.query(`CREATE FUNCTION refuse_sample() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF (to_jsonb(NEW)->>'${field}')='reject' THEN RAISE EXCEPTION 'fixture refused this record'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER reject_sample BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION refuse_sample()`);
    await f.start();
    await f.phase('changes');
    await until(async()=>(await f.status())?.problems.some(p=>p.reason==='invalid-record')||undefined,'failed row reported',5000);
    const report=await response<ProjectSyncReportPage>(await f.request(f.admin,f.path+'/report?remoteProject='+f.selection.remoteProject),200);
    const rejected=report.items.find(item=>item.reason==='invalid-record');
    assert.deepEqual(rejected?.warnings,['P0001']);
    const data=kind==='history'?await f.db.pool.query("SELECT new_value #>> '{}' AS value FROM issue_history WHERE created_at=$1",[created]):
      await f.db.pool.query(`SELECT ${field} AS value FROM ${table}`);
    assert.deepEqual(data.rows.map(row=>row.value).filter(x=>rows.includes(x)).sort(),['left','right']);
  });
}

test('a rejected issue logs only its remote ID and SQLSTATE and does not stop a later page',async t=>{
  const source=new PassSource(3,1);
  const f=await passFixture(t,source);
  await f.db.pool.query(`CREATE FUNCTION refuse_one_issue() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.number=2 THEN RAISE EXCEPTION 'private@example.test: % by %', NEW.title, NEW.external_author; END IF; RETURN NEW; END $$;
    CREATE TRIGGER reject_one_issue BEFORE INSERT ON issues FOR EACH ROW EXECUTE FUNCTION refuse_one_issue()`);
  await f.start();
  await f.phase('changes');
  assert.deepEqual((await f.rows()).map(row=>row.number),[1,3]);
  const logs=f.app.get(DiagnosticTelemetry).recentLogs().filter(log=>log.event==='project_record_rejected');
  assert.ok(logs.length);
  for (const {timestamp:_timestamp,...log} of logs) assert.deepEqual(log,
    {component:'application',level:'warn',event:'project_record_rejected',remoteId:sourceIssue(2).id,errorCode:'P0001'});
  const report=await response<ProjectSyncReportPage>(await f.request(f.admin,f.path+'/report?remoteProject='+f.selection.remoteProject),200);
  assert.deepEqual(report.items.find(item=>item.reason==='invalid-record' && item.sourceId===sourceIssue(2).id)?.warnings,['P0001']);
});

test('wrong parent level is explicit in the rejected child report',async t=>{
  const source=new PassSource(2,1);
  source.issue=n=>({...sourceIssue(n),parent:n===2?{id:sourceIssue(1).id,key:sourceIssue(1).key}:null});
  const f=await passFixture(t,source);
  await f.start();
  await f.phase('changes');
  assert.deepEqual((await f.rows()).map(row=>row.number),[1]);
  const report=await response<ProjectSyncReportPage>(await f.request(f.admin,f.path+'/report?remoteProject='+f.selection.remoteProject),200);
  const rejected=report.items.find(item=>item.reason==='invalid-record' && item.sourceId===sourceIssue(2).id);
  assert.deepEqual(rejected?.warnings,['PARENT_LEVEL_MISMATCH']);
});

test('one failing download does not stall other files or subsequent issue pages',async t=>{
  const source=new PassSource(3,1);
  const {SourceFailure}=await import('../src/modules/peer-sync/project-source');
  source.withDetails=true;
  source.detailsByKind.attachment=['left','reject','right'].map(id=>({...stamp,id,kind:'attachment',size:3,name:id,mediaType:'text/plain'}));
  const read=source.attachment.bind(source);
  Object.assign(source,{attachment:async(_project:unknown,_issue:unknown,id:string)=>{
    if (id==='reject') throw new SourceFailure('retry');
    return read();
  }});
  const f=await passFixture(t,source);
  await f.start();
  await f.phase('changes');
  assert.deepEqual((await f.db.pool.query('SELECT name FROM issue_attachments ORDER BY name')).rows.map(r=>r.name),['left','right']);
  assert.equal((await f.rows()).length,3);
});

test('a rejected relationship does not roll back either endpoint or unrelated links',async t=>{
  const source=new PassSource(4,4);
  source.issue=n=>{
    const row=sourceIssue(n);
    if (n===1) row.links=[2,3,4].map(number=>({type:{id:'10',name:'Blocks'},inward:false,other:sourceIssue(number)}));
    return row;
  };
  const f=await passFixture(t,source);
  await f.db.pool.query(`CREATE FUNCTION refuse_one_link() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF EXISTS(SELECT FROM issues WHERE id=NEW.target_id AND number=3) THEN RAISE EXCEPTION 'fixture refused this link'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER reject_one_link BEFORE INSERT ON issue_links FOR EACH ROW EXECUTE FUNCTION refuse_one_link()`);
  await f.start();await f.phase('changes');
  assert.equal((await f.rows()).length,4);
  assert.deepEqual((await f.db.pool.query('SELECT i.number FROM issue_links l JOIN issues i ON i.id=l.target_id ORDER BY i.number')).rows.map(r=>r.number),[2,4]);
});

test('rejected Jira attachment metadata and staged files have warning codes and safe log entries',async t=>{
  const source=new PassSource(1);
  source.withDetails=true;
  const attachment=[{...upload,id:'11001',size:-1},{...upload,id:'11002',size:3,filename:'   '}];
  source.detailsByKind.attachment=attachment.map(file=>({...stamp,id:file.id,kind:'attachment',size:file.size,name:file.filename,mediaType:file.mimeType}));
  Object.assign(source,{details:async(project:SourceProject,issue:SourceIssueIdentity)=>{
    const transport={site:{baseUrl:'https://warehouse.example'},readPage:async()=>({status:200,headers:{},
      body:Buffer.from(JSON.stringify({...issue,fields:{project,security:null,comment:{total:0},attachment}}))})};
    return detailPage(transport as unknown as PeerTransport,project,issue,'attachment',null,{projectKey:project.key});
  }});
  const f=await passFixture(t,source);
  await f.start();await f.idle();
  const report=await response<ProjectSyncReportPage>(await f.request(f.admin,f.path+'/report?remoteProject='+f.selection.remoteProject),200);
  const rejected=report.items.filter(row=>row.reason==='invalid-record' && row.kind==='attachment');
  assert.deepEqual(rejected.map(row=>[row.sourceId,row.warnings]),[['11001',['INVALID_INPUT']],['11002',['INVALID_INPUT']]]);
  const logs=f.app.get(DiagnosticTelemetry).recentLogs().filter(log=>log.event==='project_record_rejected');
  for (const {id} of attachment) assert.ok(logs.some(log=>log.remoteId===id && log.errorCode==='INVALID_INPUT'));
});
