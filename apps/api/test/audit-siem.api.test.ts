import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm,stat,writeFile} from 'node:fs/promises';
import {createServer,type AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {issueFixture,response} from './issues-fixture';
import {pauseConsumer} from './fixtures/security-detect';
import {until,webhookReceiver,withWebhookEnv} from './fixtures/webhooks';

const path = '/admin/audit/settings';
type Settings = {version:number;coverage:Record<string,string>;streamEnabled:boolean};
const topic = ['audit.entry.recorded','audit.settings.changed'];
async function enableStream(f:Awaited<ReturnType<typeof issueFixture>>) {
  const settings = await response<Settings>(await f.request(f.admin,path),200);
  await response(await f.request(f.admin,path,'PUT',{...settings,streamEnabled:true}),200);
}

test('organization audit webhook delivers strictly projected events and permits journal inspection only by authorized administrators',async t=>{
  withWebhookEnv(t);
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const sink = await webhookReceiver(t,message=>message.reply.writeHead(204).end());
  const input = {name:'SIEM центрального склада',url:sink.url,events:topic};
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/webhooks','POST',input),400);
  await response(await f.request(f.member,'/admin/webhooks','POST',input),403);
  const {item} = await response<{item:{id:string}}>(await f.request(f.admin,'/admin/webhooks','POST',input),201);
  await enableStream(f);
  const sensitive = 'Служебный адрес операторов, только для админки';
  await response(await f.request(f.admin,'/permissions/directory/groups','POST',{name:sensitive}),201);
  const sent = await until(()=>sink.requests.find(req=>req.body.objects.some(item=>'action' in item&&item.action==='permission-directory.admin')),'audit entry webcast');
  assert.equal(sent.body.event,'audit.entry.recorded');
  assert.deepEqual(Object.keys(sent.body.objects[0]!).sort(),['action','area','id','kind','outcome']);
  assert.ok(!JSON.stringify(sent.body).includes(sensitive));
  await until(()=>sink.requests.find(req=>req.body.event==='audit.settings.changed'),'audit settings event');
  const deliveries = '/admin/webhooks/'+item.id+'/deliveries';
  await response(await f.request(f.member,deliveries),403);
  const {items} = await response<{items:{id:string;eventId:string}[]}>(await f.request(f.admin,deliveries),200);
  const delivery = items.find(job=>job.eventId===sent.body.id);
  assert.ok(delivery);
  const detail = await response<{attempts:{requestBody:string}[]}>(await f.request(f.admin,deliveries+'/'+delivery.id),200);
  assert.deepEqual(JSON.parse(detail.attempts[0]!.requestBody),sent.body);
});

test('SIEM file is independent of an unavailable syslog collector and replay keeps the stable audit entry ID',async t=>{
  const spool = await mkdtemp(join(tmpdir(),'taskcup-audit-siem-'));
  t.after(()=>rm(spool,{recursive:true}));
  const expired = 'taskcup-audit-2000-01-01.jsonl';
  await writeFile(join(spool,expired),'{"expired":true}\n',{mode:0o600});
  await writeFile(join(spool,'other-2000-01-01.jsonl'),'{"kept":true}\n',{mode:0o600});
  const chunks:Buffer[] = [];
  const server = createServer(socket=>{socket.on('data',(data:Buffer)=>chunks.push(data));});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port = (server.address() as AddressInfo).port;
  const stop = ()=>new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
  await stop();
  t.after(()=>server.listening?stop():undefined);
  withWebhookEnv(t,{AUDIT_LOG_DIR:spool,AUDIT_SYSLOG_URL:'tcp://127.0.0.1:'+port});
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await enableStream(f);
  const label = 'Группа с конфиденциальным именем';
  await response(await f.request(f.admin,'/permissions/directory/groups','POST',{name:label}),201);
  const contents = await until(async ()=>{
    const file = (await readdir(spool)).find(name=>name.startsWith('taskcup-audit-') && name!==expired);
    if (!file) return;
    const data = await readFile(join(spool,file),'utf8');
    return data.includes('permission-directory.admin') ? data : undefined;
  },'local JSON Lines audit output');
  const records = contents.trim().split('\n').map(line=>JSON.parse(line) as {action:string;id:string});
  assert.ok(!contents.includes(label));
  await until(async()=> (await readdir(spool)).includes(expired)?undefined:true,'expired audit segment removed');
  assert.equal(await readFile(join(spool,'other-2000-01-01.jsonl'),'utf8'),'{"kept":true}\n');
  const record = records.find(item=>item.action==='permission-directory.admin')!;
  assert.equal(records.filter(item=>item.id===record.id).length,1);
  const failed = await until(async()=>{
    const {rows:[letter]} = await f.db.pool.query<{id:string}>(`SELECT id FROM outbox_dead_letters
      WHERE consumer='audit.syslog' AND payload->>'id'=$1`,[record.id]);
    return letter;
  },'unavailable syslog collected a durable failure');
  await new Promise<void>(resolve=>server.listen(port,'127.0.0.1',resolve));
  await f.db.pool.query('UPDATE outbox_dead_letters SET retry_at=now() WHERE id=$1',[failed.id]);
  const frame = await until(()=>{
    const wire = Buffer.concat(chunks).toString();
    return wire.includes(record.id) ? wire : undefined;
  },'syslog octet-counted audit data');
  assert.match(frame,/\d+ <134>1 \S+ - taskcup-audit - audit-entry - /);
  const split = frame.indexOf(' ');
  assert.equal(Number(frame.slice(0,split)),Buffer.byteLength(frame.slice(split+1)));
  assert.ok(!frame.includes(label));
});

async function journalFile(spool:string,text:string) {
  return until(async ()=>{
    const file = (await readdir(spool)).find(name=>/^taskcup-audit-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name));
    if (!file) return;
    const data = await readFile(join(spool,file),'utf8');
    return data.includes(text) ? join(spool,file) : undefined;
  },'audit record in the local journal file');
}

test('a configured log-shipper group may read the SIEM journal file while other users never can',async t=>{
  const spool = await mkdtemp(join(tmpdir(),'taskcup-audit-group-'));
  t.after(()=>rm(spool,{recursive:true}));
  withWebhookEnv(t,{AUDIT_LOG_DIR:spool,AUDIT_LOG_FILE_MODE:'0640'});
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await enableStream(f);
  await response(await f.request(f.admin,'/permissions/directory/groups','POST',{name:'Отгрузки для SIEM'}),201);
  const file = await journalFile(spool,'permission-directory.admin');
  assert.equal((await stat(file)).mode&0o777,0o640);
  assert.equal((await stat(spool)).mode&0o057,0o050);
});

test('switching streaming off drains audit events recorded while it was on',async t=>{
  const spool = await mkdtemp(join(tmpdir(),'taskcup-audit-drain-'));
  t.after(()=>rm(spool,{recursive:true}));
  withWebhookEnv(t,{AUDIT_LOG_DIR:spool});
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const paused = await pauseConsumer(f,'audit.file');
  try {
    await enableStream(f);
    await response(await f.request(f.admin,'/permissions/directory/groups','POST',{name:'Группа до выключения потока'}),201);
    const settings = await response<Settings>(await f.request(f.admin,path),200);
    await response(await f.request(f.admin,path,'PUT',{...settings,streamEnabled:false}),200);
  } finally { paused.release(); }
  const file = await journalFile(spool,'permission-directory.admin');
  assert.ok((await readFile(file,'utf8')).includes('"action":"permission-directory.admin"'));
});
