import assert from 'node:assert/strict';
import {spawn,type ChildProcess} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {test} from 'node:test';
import type {IssueLink,Worklog} from '@taskcup/shared';
import {PeerReconciler} from '../src/modules/peer-sync/reconciler';
import {seed} from '../src/seed';
import {comments,issue,pair,wake,type Instance} from './fixtures/peer-sync-sites';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {createTestServer} from './harness';
import {issueFixture,response} from './issues-fixture';

const issuePath=(key:string)=>'/issues/'+key;
const worklogs=async (instance:Instance,key:string)=>{
  const {items}=await response<{items:Worklog[]}>(await instance.request(instance.member,issuePath(key)+'/worklogs'),200);
  return items.map(({comment,seconds})=>({comment,seconds})).sort((a,b)=>a.comment.localeCompare(b.comment));
};
const worklog=(comment:string,seconds:number)=>({
  seconds,comment,startedAt:new Date(Date.now()-3_600_000).toISOString(),visibility:null,adjustment:{mode:'leave'},
});
const enableWorklogs=(instance:Instance)=>instance.db.pool.query('UPDATE worklog_settings SET enabled=true WHERE singleton');
const upload=(site:Instance,path:string,name:string,contents:string,method='POST',actor=site.member)=>{
  const data=new FormData();
  data.append('file',new Blob([contents],{type:'text/plain'}),name);
  return fetch(site.base+path,{
    method,headers:{cookie:actor.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'},body:data,
  });
};

test('Taskcup imports one public worklog per source across different request IDs',async t=>{
  const instance=await issueFixture(t);
  await enableWorklogs(instance);
  const target=await issue(instance,'Остановился счётчик на складе');
  const path=issuePath(target.key)+'/peer-site-sync/import-worklogs/';
  const {seconds,startedAt,comment}=worklog('Инженер проверил соединение',1200);
  const input={seconds,startedAt,comment,sourceId:randomUUID()};
  await response(await instance.request(instance.viewer,path+randomUUID(),'PUT',input),403);
  await response(await instance.request(instance.member,path+'мусор','PUT',input),400);
  const [a,b]=await Promise.all([instance.member,instance.admin].map(async actor=>
    response<{id:string}>(await instance.request(actor,path+randomUUID(),'PUT',input),200)));
  assert.deepEqual(a,b);
  assert.deepEqual(await worklogs(instance,target.key),[{comment,seconds}]);
  const timeline=issuePath(target.key)+'/peer-site-sync';
  const before=await response<{items:(Worklog & {source?:string})[]}>(await instance.request(instance.viewer,timeline+'/worklogs'),200);
  assert.deepEqual(before.items.map(item=>item.source),[input.sourceId]);
  const administratorOwns=before.items[0]!.author.id===instance.admin.id;
  const own=administratorOwns?instance.admin:instance.member;
  await response(await instance.request(own,issuePath(target.key)+'/worklogs/'+a!.id,'PATCH',{
    visibility:{kind:'role',id:administratorOwns?'admin':'member'},
  }),200);
  const after=await response<{items:unknown[]}>(await instance.request(instance.admin,timeline+'/worklogs'),200);
  assert.deepEqual(after.items,[]);
  const legacy=await response<{worklogs:Record<string,string>}>(await instance.request(instance.admin,timeline+'/item-sources'),200);
  assert.deepEqual(legacy.worklogs,{});
  const hidden=await response(await instance.request(instance.outsider,timeline+'/worklogs'),404);
  assert.deepEqual(hidden,await response(await instance.request(instance.outsider,
    timeline.replace(target.key,'SHIP-90127')+'/worklogs'),404));
  await response(await instance.request(own,issuePath(target.key)+'/worklogs/'+a!.id,'DELETE'),204);
  assert.deepEqual(await response(await instance.request(instance.member,path+randomUUID(),'PUT',input),200),a);
  assert.deepEqual(await worklogs(instance,target.key),[]);
});

test('Taskcup imports one attachment per source across different service identities',async t=>{
  const instance=await issueFixture(t);
  const target=await issue(instance,'Опись грузовых мест');
  const path=issuePath(target.key)+'/peer-site-sync/import-attachments?sourceId=';
  const sourceId=randomUUID();
  const filename='Опись погрузки.txt';
  const content='Три коробки приняты в терминале.';
  await response(await upload(instance,path+sourceId,filename,content,'PUT',instance.viewer),403);
  await response(await upload(instance,path+'мусор',filename,content,'PUT'),400);
  const [a,b]=await Promise.all([instance.member,instance.admin].map(async actor=>
    response<{id:string}>(await upload(instance,path+sourceId,filename,content,'PUT',actor),200)));
  assert.deepEqual(a,b);
  const read=await response<{items:{id:string;name:string;source?:string}[]}>(
    await instance.request(instance.viewer,issuePath(target.key)+'/peer-site-sync/attachments'),200);
  assert.deepEqual(read.items.map(({id,name,source})=>({id,name,source})),[{id:a!.id,name:filename,source:sourceId}]);
});

test('upgrading a populated Taskcup retains worklog source receipts from the previous peer protocol',async t=>{
  withWebhookEnv(t,{DEMO_ADMIN_PASSWORD:'legacy-test-admin',DEMO_USER_PASSWORD:'legacy-test-user'});
  const sourceId=randomUUID();
  const expected:{issueId?:string;worklogId?:string}={};
  const server=await createTestServer(undefined,undefined,'4097',async pool=>{
    await seed(pool);
    const {rows:[owner]}=await pool.query<{id:string;author_id:string}>(`
      INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
      SELECT p.id,27,t.id,s.id,r.id,'Проверка старой поставки',p.lead_id FROM projects p
      JOIN issue_types t ON t.project_id=p.id AND t.is_default
      JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
      JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default
      WHERE p.key='MOB' RETURNING id,author_id`);
    assert.ok(owner);
    const {rows:[worklog]}=await pool.query<{id:string}>(`
      INSERT INTO worklog_entries(issue_id,author_id,seconds,started_at,comment)
      VALUES($1,$2,1800,now()-interval '1 hour','Пересчитаны места в накладной') RETURNING id`,[owner.id,owner.author_id]);
    expected.issueId=owner.id;
    expected.worklogId=worklog!.id;
    await pool.query(`
      INSERT INTO peer_sync_worklog_receipts(issue_id,actor_id,request_id,worklog_id,source_id) VALUES($1,$2,$3,$4,$5)`,
    [owner.id,owner.author_id,randomUUID(),worklog!.id,sourceId]);
  });
  t.after(server.close);
  const {rows}=await server.db.pool.query(`
    SELECT o.issue_id AS "issueId",o.worklog_id AS "worklogId",w.comment,w.seconds FROM peer_sync_worklog_origins o
    JOIN worklog_entries w ON w.id=o.worklog_id WHERE o.source_id=$1`,[sourceId]);
  assert.deepEqual(rows,[{...expected,comment:'Пересчитаны места в накладной',seconds:1800}]);
});

test('public Taskcup comments and worklogs synchronize in both directions through a third site',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'127.0.0.1'});
  const cluster=process.env.DATABASE_URL;
  const a=await issueFixture(t);
  process.env.DATABASE_URL=cluster;
  const hub=await issueFixture(t);
  process.env.DATABASE_URL=cluster;
  const c=await issueFixture(t);
  const sites=[a,hub,c];
  await Promise.all(sites.map(enableWorklogs));
  const [left,middle,right]=await Promise.all(sites.map(site=>issue(site,'Пропуск на разгрузку проверен')));
  const issues=[left!,middle!,right!];
  await pair(hub,a,middle!,left!,'taskcup',{syncWorklogs:true});
  await pair(hub,c,middle!,right!,'taskcup',{syncWorklogs:true});
  const entries=[
    {comment:'Документы проверены на складе в Плевене',seconds:1200},
    {comment:'Маршрут подтверждён диспетчером',seconds:1800},
    {comment:'Водитель закончил разгрузку в Руан',seconds:2400},
  ];
  await Promise.all(sites.map(async (site,index)=>{
    const path=issuePath(issues[index]!.key);
    const entry=entries[index]!;
    await response(await site.request(site.member,path+'/comments','POST',{body:entry.comment}),201);
    await response(await site.request(site.member,path+'/worklogs','POST',worklog(entry.comment,entry.seconds)),201);
  }));
  const expectedComments=entries.map(item=>item.comment).sort();
  const expectedWorklogs=[...entries].sort((a,b)=>a.comment.localeCompare(b.comment));
  for (let round=0;round<3;round++) {
    await wake(hub);
    await until(async()=>{
      const actual=await Promise.all(sites.map(async (site,index)=>{
        const key=issues[index]!.key;
        return {comments:await comments(site,key),worklogs:await worklogs(site,key)};
      }));
      if (actual.some(site=>site.comments.length<3 || site.worklogs.length<3)) return;
      for (const site of actual) assert.deepEqual(site,{comments:expectedComments,worklogs:expectedWorklogs});
      return true;
    },'the chain lost a source item',12_000);
  }
});

test('relinking Taskcups preserves the one comment copy and follows later edits and deletion',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'127.0.0.1'});
  const cluster=process.env.DATABASE_URL;
  const first=await issueFixture(t);
  process.env.DATABASE_URL=cluster;
  const second=await issueFixture(t);
  const a=await issue(first,'Проверка сопроводительных документов');
  const b=await issue(second,'Проверка сопроводительных документов');
  const forward=await pair(first,second,a,b,'taskcup');
  await pair(second,first,b,a,'remote');
  const text='Сверена подпись диспетчера.';
  const original=await response<{id:string;version:number}>(await first.request(first.member,issuePath(a.key)+'/comments','POST',{
    body:text,
  }),201);
  const expectCopy=async (expected:string[])=>{
    await Promise.all([wake(first),wake(second)]);
    await until(async()=>{
      const actual=await comments(second,b.key);
      return JSON.stringify(actual)===JSON.stringify(expected)||undefined;
    },'the peer changes did not reach the other copy',20_000);
    assert.deepEqual(await comments(first,a.key),expected);
  };
  await expectCopy([text]);
  await response(await first.request(first.admin,forward.path+'/issues/'+forward.binding.id+'?version=1','DELETE'),204);
  await forward.bind(a,b,'taskcup');
  await expectCopy([text]);
  const byId=issuePath(a.key)+'/comments/'+original.id;
  const changed='Сверена подпись диспетчера и проверена дата.';
  await response(await first.request(first.member,byId,'PATCH',{version:original.version,body:changed}),200);
  await expectCopy([changed]);
  await response(await first.request(first.member,byId,'DELETE'),204);
  await expectCopy([]);
});

test('three successive bidirectional reconciliations preserve worklogs, attachments, links and labels',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'127.0.0.1'});
  const cluster=process.env.DATABASE_URL;
  const first=await issueFixture(t);
  process.env.DATABASE_URL=cluster;
  const second=await issueFixture(t);
  await Promise.all([first,second].map(enableWorklogs));
  const a=await issue(first,'Проверка отправления');
  const b=await issue(second,'Проверка отправления');
  const aRelated=await issue(first,'Подписанная опись');
  const bRelated=await issue(second,'Подписанная опись');
  const config={syncWorklogs:true,syncAttachments:true,linkMappings:[{localType:'relates',remoteType:'relates',inward:false}]};
  const forward=await pair(first,second,a,b,'taskcup',config);
  const backward=await pair(second,first,b,a,'remote',config);
  // The second issue must use the same site so that both ends of a link are mapped.
  await forward.bind(aRelated,bRelated,'taskcup');
  await backward.bind(bRelated,aRelated,'remote');
  const pathA=issuePath(a.key),pathB=issuePath(b.key);
  await response(await first.request(first.member,pathA,'PATCH',{labels:['разгрузка','хрупкий груз']}),200);
  await response(await first.request(first.member,pathA+'/links','POST',{type:'relates',targetKey:aRelated.key}),201);
  const add=async (site:Instance,path:string,comment:string,seconds:number)=>
    response(await site.request(site.member,path+'/worklogs','POST',worklog(comment,seconds)),201);
  await Promise.all([
    upload(first,pathA+'/attachments','Накладная.txt','Накладная: груз проверен.').then(result=>response(result,201)),
    upload(second,pathB+'/attachments','Сверка.txt','Данные сверены до отправления.').then(result=>response(result,201)),
  ]);
  const expected:{comment:string;seconds:number}[]=[];
  for (let round=0;round<3;round++) {
    const left={comment:'Выезд со склада '+round,seconds:60*(round+1)};
    const right={comment:'Получение в терминале '+round,seconds:60*(round+11)};
    expected.push(left,right);
    await Promise.all([add(first,pathA,left.comment,left.seconds),add(second,pathB,right.comment,right.seconds)]);
    await Promise.all([wake(first),wake(second)]);
    await until(async()=>{
      const aEntries=await worklogs(first,a.key),bEntries=await worklogs(second,b.key);
      if (aEntries.length<expected.length || bEntries.length<expected.length) return;
      const order=[...expected].sort((a,b)=>a.comment.localeCompare(b.comment));
      assert.deepEqual(aEntries,order);
      assert.deepEqual(bEntries,order);
      return true;
    },'bidirectional reconciliation did not finish',20_000);
  }
  for (const [site,path,related] of [[first,pathA,aRelated],[second,pathB,bRelated]] as const) {
    const files=await response<{items:{id:string;name:string}[]}>(await site.request(site.member,path+'/attachments'),200);
    assert.deepEqual(files.items.map(file=>file.name).sort(),['Накладная.txt','Сверка.txt']);
    const contents=new Map([['Накладная.txt','Накладная: груз проверен.'],['Сверка.txt','Данные сверены до отправления.']]);
    for (const file of files.items) {
      const download=await site.request(site.member,path+'/attachments/'+file.id);
      assert.equal(download.status,200);
      assert.equal(await download.text(),contents.get(file.name));
    }
    // Worklogs can reach the peer before the issue links in the same pass.
    const links=await until(async()=>{
      const page=await response<{items:IssueLink[]}>(await site.request(site.member,path+'/links'),200);
      return page.items.length ? page : undefined;
    },'the mapped issue link did not reach '+related.key,20_000);
    assert.deepEqual(links.items.map(link=>[link.type,link.issue.key]),[['relates',related.key]]);
    const {labels}=await response<{labels:string[]}>(await site.request(site.member,path),200);
    assert.deepEqual(labels.sort(),['разгрузка','хрупкий груз']);
  }
});

test('a SIGKILL after the peer commits a worklog preserves one copy when synchronization resumes',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'127.0.0.1'});
  const cluster=process.env.DATABASE_URL;
  const destination=await issueFixture(t);
  process.env.DATABASE_URL=cluster;
  const sender=await issueFixture(t);
  const senderUrl=process.env.DATABASE_URL!;
  await Promise.all([destination,sender].map(enableWorklogs));
  // The child is the only sender replica with an active reconciliation worker.
  await sender.app.get(PeerReconciler).onModuleDestroy();
  const portReservation=createServer();
  portReservation.listen(0,'127.0.0.1');
  await once(portReservation,'listening');
  const address=portReservation.address();
  assert.ok(address && typeof address==='object');
  await new Promise<void>((resolve,reject)=>portReservation.close(error=>error?reject(error):resolve()));
  const senderBase='http://127.0.0.1:'+address.port+'/api';
  let child:ChildProcess|undefined;
  const start=async()=>{
    child=spawn(process.execPath,['--import','tsx','src/main.ts'],{
      env:{...process.env,DATABASE_URL:senderUrl,PORT:String(address.port)},stdio:'ignore',
    });
    await until(async()=>await fetch(senderBase+'/health').then(()=>true,()=>undefined),
      'the restarted Taskcup did not come up',20_000);
  };
  const stop=async()=>{
    if (!child || child.exitCode!==null || child.signalCode!==null) return;
    const finished=once(child,'exit');
    assert.ok(child.kill('SIGKILL'));
    await finished;
  };
  t.after(stop);
  let cutResponse=false,writeCommitted=false;
  const proxy=createServer((request,reply)=>{
    void (async ()=>{
      const parts:Buffer[]=[];
      for await (const part of request) parts.push(Buffer.from(part));
      const body=Buffer.concat(parts);
      const upstream=await fetch(new URL(request.url!,destination.base),{
        method:request.method,headers:{
          authorization:request.headers.authorization??'',
          'content-type':request.headers['content-type']??'application/json','x-taskcup-request':'1',
        },...(body.length?{body}:{}),
      });
      const result=Buffer.from(await upstream.arrayBuffer());
      if (cutResponse && upstream.ok && request.method==='PUT' && request.url!.includes('/import-worklogs/')) {
        writeCommitted=true;
        // The sender never sees the response to this committed write.
        return;
      }
      reply.writeHead(upstream.status,{'content-type':upstream.headers.get('content-type')??'application/json'});
      reply.end(result);
    })().catch(()=>reply.destroy());
  });
  proxy.listen(0,'127.0.0.1');
  await once(proxy,'listening');
  t.after(()=>new Promise<void>(resolve=>{
    proxy.close(()=>resolve());
    proxy.closeAllConnections();
  }));
  const proxyAddress=proxy.address();
  assert.ok(proxyAddress && typeof proxyAddress==='object');
  const destinationAsPeer={...destination,base:'http://127.0.0.1:'+proxyAddress.port+'/api'};
  await start();
  const left=await issue(sender,'Подтвердить время приёмки');
  const right=await issue(destination,'Подтвердить время приёмки');
  await pair(sender,destinationAsPeer,left,right,'taskcup',{syncWorklogs:true});
  const firstEntry={comment:'Приёмщик снял показания с датчика',seconds:1200};
  cutResponse=true;
  await response(await sender.request(sender.member,issuePath(left.key)+'/worklogs','POST',
    worklog(firstEntry.comment,firstEntry.seconds)),201);
  await sender.db.pool.query('UPDATE peer_sync_bindings SET sync_ready_at=now(),sync_revision=sync_revision+1');
  await until(()=>writeCommitted||undefined,'the worklog did not commit on the destination',20_000);
  await stop();
  assert.deepEqual(await worklogs(destination,right.key),[firstEntry]);
  cutResponse=false;
  await start();
  await sender.db.pool.query('UPDATE peer_sites SET sync_lease_until=now(),sync_backoff_until=NULL');
  await pair(destination,{...sender,base:senderBase},right,left,'remote',{syncWorklogs:true});
  const secondEntry={comment:'Перевозчик заполнил маршрутный лист',seconds:1800};
  await response(await destination.request(destination.member,issuePath(right.key)+'/worklogs','POST',
    worklog(secondEntry.comment,secondEntry.seconds)),201);
  for (let round=0;round<3;round++) {
    await Promise.all([wake(sender),wake(destination)]);
    await until(async()=>{
      const [a,b]=await Promise.all([worklogs(sender,left.key),worklogs(destination,right.key)]);
      if (a.length<2 || b.length<2) return;
      const expected=[firstEntry,secondEntry].sort((a,b)=>a.comment.localeCompare(b.comment));
      assert.deepEqual(a,expected);
      assert.deepEqual(b,expected);
      return true;
    },'the restarted pair did not finish exchanging time entries',20_000);
  }
});
