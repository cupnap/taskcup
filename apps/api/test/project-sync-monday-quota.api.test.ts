import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import type {ProjectSyncStatus} from '@taskcup/shared';
import {connectSource} from './fixtures/project-source-writers';
import {board,boardKey,mondayFixture} from './fixtures/project-source-monday';
import {passFixture} from './fixtures/project-sync-pass';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {response} from './issues-fixture';

const limits='https://developer.monday.com/api-reference/docs/rate-limits';
const day=24*60*60;
type State=Awaited<ReturnType<typeof mondayFixture>>['state'];

async function transfer(t:TestContext,prepare:(state:State)=>void) {
  withWebhookEnv(t);
  const {base,state}=await mondayFixture(t);
  prepare(state);
  const credential={kind:'token' as const,token:'monday-fixture'},project={id:board.id,key:boardKey,name:board.name};
  const f=await passFixture(t,local=>connectSource(local,'monday',{base,project,credential}),{provider:'monday',name:'Launch workspace',
    baseUrl:'https://company.monday.com',remoteProject:board.id,credential});
  await f.start(undefined,{confirmUnrestricted:true});
  await f.idle();
  const every=async()=>until(async()=>(await f.status())?.refresh?.everySeconds,'the refresh interval is not shown',20_000);
  // The same pass after some time without a change on the board or in Taskcup.
  const after=async(seconds:number)=>{
    await f.db.pool.query(`UPDATE peer_project_passes SET ready_at=statement_timestamp(),polling=polling||jsonb_build_object(
      'startedAt',(polling->>'startedAt')::float8-$2::float8*1000,'checkedAt',(polling->>'checkedAt')::float8-$2::float8*1000)
      WHERE source_site_id=$1`,[f.site.id,seconds]);
    await f.idle();
  };
  await f.wake();
  await f.idle();
  return {...f,monday:state,every,after};
}

for (const [plan,prepare,limit] of [
  ['Free',(state:State)=>{state.tier='free';state.callLimit=undefined;},200],
  ['an unknown',(state:State)=>{state.tier=null;state.callLimit=undefined;},200],
  ['Standard',(state:State)=>{state.tier='standard';state.callLimit=undefined;},1000],
  ['extended Standard',(state:State)=>{state.tier='standard';state.callLimit=2000;},2000],
] as const) test(limits+' a quiet board takes at most half of the daily calls of '+plan+' plan',async t=>{
  const f=await transfer(t,prepare);
  const every=await f.every();
  f.monday.operations.length=0;
  const rounds=limit===200?24:48;
  for (let step=0;step<rounds;step++) await f.after(day/rounds);
  const scans=f.monday.operations.filter(operation=>operation==='TaskcupItems').length;
  const questions=f.monday.operations.filter(operation=>['TaskcupAccount','TaskcupCallLimit'].includes(operation)).length;
  assert.ok(questions<=2,'the limit is asked for once a day');
  const perDay=limit===200?f.monday.operations.length:Math.ceil((f.monday.operations.length-questions)/scans*day/every)+questions;
  assert.ok(scans>=3,'the board is still read: '+scans);
  assert.ok(perDay<=limit/2,perDay+' calls a day for a limit of '+limit+', a reading every '+every+' seconds');
});

test(limits+' boards of one account share the half, and a board of another account does not count',async t=>{
  const f=await transfer(t,state=>{state.tier='free';state.callLimit=undefined;});
  const alone=await f.every();
  const add=async(baseUrl:string,account:string)=>{
    const site=async(url:string)=>{
      const {rows:[row]}=await f.db.pool.query<{id:string}>("INSERT INTO peer_sites(project_id,name,provider,base_url) VALUES($1,$2,'monday',$2) RETURNING id",
        [f.main.id,url]);
      await f.db.pool.query(`INSERT INTO peer_sync_configurations(site_id,enabled,sync_comments,sync_attachments,statuses,authentication,authorization_state)
        VALUES($1,false,false,false,'[]','token','required')`,[row!.id]);
      return row!.id;
    };
    await f.db.pool.query(`INSERT INTO peer_project_passes(site_id,source_site_id,remote_project,source_key,source_name,actor_id,external_author_id,
        credential,mapping,ready_at,polling)
      SELECT $1,$2,'990099','MARK','Marketing',actor_id,external_author_id,credential,mapping,'infinity',jsonb_build_object('account',$4::text)
      FROM peer_project_passes WHERE source_site_id=$3`,[await site(baseUrl+'/copy'),await site(baseUrl),f.site.id,account]);
  };
  await add('https://other.monday.com','555');
  await f.after(0);
  assert.equal(await f.every(),alone);
  const {rows:[own]}=await f.db.pool.query<{account:string}>("SELECT polling->>'account' AS account FROM peer_project_passes WHERE source_site_id=$1",[f.site.id]);
  await add('https://api.monday.com',own!.account);
  await f.after(0);
  const shared=await f.every();
  assert.ok(Math.abs(shared/alone-2*98/96)<0.01,shared+' seconds instead of about twice '+alone);
});

test(limits+' an exhausted daily limit pauses the transfer until midnight UTC, and the settings show it',async t=>{
  const f=await transfer(t,state=>{state.tier='free';state.callLimit=undefined;});
  await f.control('enable-writeback');
  await f.idle();
  f.monday.status=429;
  f.monday.errors=[{message:'Daily limit exceeded',extensions:{code:'DAILY_LIMIT_EXCEEDED',status_code:429,retry_in_seconds:60}}];
  f.monday.operations.length=0;
  await f.wake();
  const paused=await until(async()=>(await f.status())?.refresh?.pausedUntil,'the pause is not shown',20_000);
  const midnight=new Date();
  midnight.setUTCHours(24,0,0,0);
  const late=(Date.parse(paused)-midnight.getTime())/1000;
  assert.ok(late>=0 && late<=300,'the pause ends '+late+' seconds after the reset');
  const asked=f.monday.operations.length;
  assert.ok(asked<=2,'requests before the pause: '+asked);
  const {rows:[issue]}=await f.db.pool.query<{key:string}>(`SELECT p.key||'-'||i.number AS key FROM issues i JOIN projects p ON p.id=i.project_id
    WHERE i.project_id=$1 AND i.number=1`,[(await f.status())!.projectId]);
  await response(await f.request(f.admin,'/issues/'+issue!.key,'PATCH',{title:'Press kit for the launch'}),200);
  await new Promise(resolve=>setTimeout(resolve,3000));
  assert.equal(f.monday.operations.length,asked,'neither the transfer nor an edit repeats a request');
  f.monday.status=200;
  f.monday.errors=undefined;
  await f.control('pause');
  await f.control('resume');
  await until(async()=>f.monday.pressName==='Press kit for the launch'||undefined,'the transfer did not go on by hand',20_000);
  await f.idle();
  assert.equal((await f.status())?.refresh?.pausedUntil,undefined);
});

test(limits+' a Taskcup edit is sent at once without reading the board again, and resuming reads the board at once',async t=>{
  const f=await transfer(t,state=>{state.tier='free';state.callLimit=undefined;});
  await f.control('enable-writeback');
  await f.idle();
  await f.after(0);
  f.monday.operations.length=0;
  const {rows:[issue]}=await f.db.pool.query<{key:string}>(`SELECT p.key||'-'||i.number AS key FROM issues i JOIN projects p ON p.id=i.project_id
    WHERE i.project_id=$1 AND i.number=1`,[(await f.status())!.projectId]);
  await response(await f.request(f.admin,'/issues/'+issue!.key,'PATCH',{title:'Press kit for the launch'}),200);
  await until(async()=>f.monday.pressName==='Press kit for the launch'||undefined,'the edit was not sent',20_000);
  await f.idle();
  assert.ok(!f.monday.operations.includes('TaskcupItems'),f.monday.operations.join());
  f.monday.venueName='Book another venue';
  await f.control('pause');
  await f.control('resume');
  await until(async()=>(await f.rows()).some(row=>row.title==='Book another venue')||undefined,'the board was not read',20_000);
});

for (const both of [false,true]) for (const retry of [false,true]) test('platform_api '+(retry?'503 Retry-After':'502')+' keeps polling with '+(both?'200 calls':'the account plan'),async t=>{
  const f=await transfer(t,state=>{state.tier='standard';});
  const metadata=['TaskcupCallLimit',...both?['TaskcupAccount']:[]];
  f.monday.metadataFailures=new Set(metadata);
  if (retry) f.monday.retryAfter='60';
  f.monday.operations.length=0;
  f.monday.venueName='Reserve the new venue';
  await f.db.pool.query("UPDATE peer_project_passes SET polling=polling-'checkedAt'");
  for (let turn=0;turn<3;turn++) {
    await f.wake();
    await until(async()=>{
      const pass=await f.passRow();
      return pass && !pass.lease && pass.remaining>0 && (pass.last_problem || pass.remaining>10)?pass:undefined;
    },'the poll did not finish',20_000);
  }
  assert.ok((await f.rows()).some(row=>row.title===f.monday.venueName),f.monday.operations.join());
  assert.deepEqual(f.monday.operations.filter(op=>op==='TaskcupAccount' || op==='TaskcupCallLimit'),['TaskcupAccount','TaskcupCallLimit']);
  const {rows:[row]}=await f.db.pool.query("SELECT polling->'limit' AS calls FROM peer_project_passes");
  assert.equal(row.calls,both?200:1000);
  f.monday.operations.length=0;
  await f.after(3500);
  assert.ok(!f.monday.operations.includes('TaskcupAccount'));
  f.monday.metadataFailures=undefined;
  await f.after(101);
  assert.equal(f.monday.operations.filter(op=>op==='TaskcupAccount').length,1);
});

test('shared daily pause expires automatically for writeback and a second import',async t=>{
  const f=await transfer(t,state=>{state.tier='free';state.callLimit=undefined;});
  await f.control('enable-writeback');
  await f.idle();
  const {rows:[issue]}=await f.db.pool.query<{key:string}>(`SELECT p.key||'-'||i.number AS key FROM issues i JOIN projects p ON p.id=i.project_id
    WHERE i.project_id=$1 AND i.number=1`,[(await f.status())!.projectId]);
  f.monday.status=429;
  f.monday.errors=[{message:'Daily limit exceeded',extensions:{code:'DAILY_LIMIT_EXCEEDED',status_code:429}}];
  await response(await f.request(f.admin,'/issues/'+issue!.key,'PATCH',{title:'Send after midnight'}),200);
  const pause=await until(async()=>(await f.status())?.refresh?.pausedUntil,'no pause for writeback',20_000);
  // A second snapshot queued on the same connection when the token ran out.
  f.monday.secondBoard='4810000087';
  const {rows:[other]}=await f.db.pool.query<{id:string}>(`INSERT INTO peer_sites(project_id,name,provider,base_url)
    VALUES($1,'Delivery board','monday','https://second.monday.com') RETURNING id`,[f.main.id]);
  await f.db.pool.query(`INSERT INTO peer_sync_configurations(site_id,enabled,sync_comments,sync_attachments,statuses,authentication,authorization_state)
    VALUES($1,false,false,false,'[]','token','required')`,[other!.id]);
  await f.db.pool.query(`INSERT INTO peer_project_passes(site_id,source_site_id,remote_project,source_key,source_name,
    actor_id,external_author_id,credential,mapping,confirmed_unrestricted)
    SELECT $1,source_site_id,$2,'DEL','Delivery',actor_id,external_author_id,credential,mapping,true
    FROM peer_project_passes WHERE source_site_id=$3`,[other!.id,f.monday.secondBoard,f.site.id]);
  const second=async()=>(await response<ProjectSyncStatus>(await f.request(f.admin,f.path+'/status?remoteProject='+f.monday.secondBoard),200)).pass;
  const waiting=await until(async()=>(await second())?.refresh?.pausedUntil,'no pause for the second snapshot',20_000);
  const midnight=new Date().setUTCHours(24,0,0,0);
  for (const date of [pause,waiting]) assert.ok(Date.parse(date)>=midnight && Date.parse(date)<=midnight+300_000);
  assert.equal(f.monday.writes.length,0);
  f.monday.status=200;
  f.monday.errors=undefined;
  await f.db.pool.query("UPDATE peer_project_passes SET ready_at=clock_timestamp() WHERE last_problem='daily-limit'");
  await until(async()=>f.monday.pressName==='Send after midnight' && (await second())?.phase==='changes' &&
    (await f.rows()).some(row=>row.title==='Schedule delivery')||undefined,'the queues did not resume',20_000);
  await until(async()=>(await f.db.pool.query(`SELECT FROM peer_project_passes WHERE lease IS NULL
    AND ready_at>clock_timestamp()+interval '10 seconds'`)).rowCount===2||undefined,'the passes did not settle',20_000);
  assert.deepEqual([f.monday.writes.length,(await f.status())?.refresh?.pausedUntil,(await second())?.refresh?.pausedUntil],[1,undefined,undefined]);
});

test('cancelled rename after a daily limit lets the new board name in',async t=>{
  const f=await transfer(t,state=>{state.tier='free';state.callLimit=undefined;});
  await f.control('enable-writeback');
  await f.idle();
  const {rows:[issue]}=await f.db.pool.query<{key:string;title:string}>(`SELECT p.key||'-'||i.number AS key,i.title FROM issues i JOIN projects p ON p.id=i.project_id
    WHERE i.project_id=$1 AND i.number=1`,[(await f.status())!.projectId]);
  const rename=async(title:string)=>response(await f.request(f.admin,'/issues/'+issue!.key,'PATCH',{title}),200);
  const push=f.monday.operations.push.bind(f.monday.operations);
  f.monday.operations.push=(...operations)=>{
    if (operations[0]==='TaskcupWriteItem') {
      f.monday.status=429;
      f.monday.errors=[{message:'Daily limit exceeded',extensions:{code:'DAILY_LIMIT_EXCEEDED',status_code:429}}];
    }
    return push(...operations);
  };
  await rename('Renamed by mistake');
  await until(async()=>(await f.status())?.refresh?.pausedUntil,'no pause',20_000);
  await rename(issue!.title);
  f.monday.pressName='New launch date';
  f.monday.operations.push=push;
  f.monday.status=200;
  f.monday.errors=undefined;
  await f.db.pool.query("UPDATE peer_project_passes SET ready_at=clock_timestamp() WHERE last_problem='daily-limit'");
  await until(async()=>(await f.passRow())?.last_problem===null||undefined,'no exit from the pause',20_000);
  await f.idle();
  assert.deepEqual([f.monday.pressName,(await f.rows())[0]?.title,f.monday.writes],['New launch date','New launch date',[]]);
});
