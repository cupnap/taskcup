import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import type {AddressInfo} from 'node:net';
import {test} from 'node:test';
import {createServer} from 'node:tls';
import type {AuditSettings,DetectionSettings} from '@taskcup/shared';
import {readMailbox} from './fixtures/greenmail';
import {eventually,mailFixture} from './fixtures/mail-test';
import {withWebhookEnv} from './fixtures/webhooks';
import {issueFixture,response} from './issues-fixture';

test('DLP alerts reach a verified recipient through the local SMTP worker without the triggering content',async t=>{
  const f = await mailFixture(t);
  await f.configureSmtp();
  const inbox = await f.recipient(f.admin);
  await response(await f.request(f.admin, '/profile', 'PATCH', {language:'es'}), 200);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) VALUES($1,$2)',[f.admin.id,inbox.email]);
  const route = '/admin/security-detect/settings';
  const settings = await response<DetectionSettings>(await f.request(f.admin,route),200);
  await response(await f.request(f.admin,route,'PUT',{...settings,recipientIds:[f.admin.id]}),200);
  const secret = 'glpat-'+'S'.repeat(20);
  const title = 'Акт приёмки с закрытыми реквизитами';
  await response(await f.request(f.member,f.list,'POST',{title,description:'Проверка ключа '+secret}),201);
  const message = await eventually(async()=>{
    return (await readMailbox(inbox)).find(mail=>mail.subject==='Alerta de seguridad de Taskcup');
  },'Security alert email reached the verified mailbox');
  assert.match(message.text ?? '',/Contenido sensible/);
  assert.match(String(message.html), /<html lang="es" dir="ltr"/);
  assert.match(message.text ?? '',/\/admin\/security-detect\/alerts\/[a-f0-9-]{36}/);
  const payload = JSON.stringify({text:message.text,html:message.html});
  for (const privateValue of [secret,title]) assert.ok(!payload.includes(privateValue));
});

test('syslog delivers a byte-framed audit record to a local collector with a trusted TLS certificate',async t=>{
  const [cert,key] = await Promise.all([readFile('/certs/server.pem'),readFile('/certs/server.key')]);
  const frames:Buffer[] = [];
  const server = createServer({cert,key},socket=>{
    const chunks:Buffer[] = [];
    socket.on('data',(chunk:Buffer)=>chunks.push(chunk));
    socket.on('end',()=>frames.push(Buffer.concat(chunks)));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve())));
  withWebhookEnv(t,{AUDIT_SYSLOG_URL:'tls://127.0.0.1:'+(server.address() as AddressInfo).port});
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const route = '/admin/audit/settings';
  const settings = await response<AuditSettings>(await f.request(f.admin,route),200);
  await response(await f.request(f.admin,route,'PUT',{...settings,streamEnabled:true}),200);
  const received = await eventually(async()=>frames.find(frame=>frame.includes('"action":"audit.manage"')),
    'The TLS collector received the settings audit record');
  const delimiter = received.indexOf(0x20);
  assert.equal(Number(received.subarray(0,delimiter)),received.length-delimiter-1);
  assert.match(received.toString(),/<134>1 \S+ - taskcup-audit - audit-entry - /);
});
