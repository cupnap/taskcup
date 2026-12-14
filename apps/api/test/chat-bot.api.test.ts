import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import type {Issue,IssueOptions} from '@taskcup/shared';
import {ChatBot,parseChatCommand} from '../src/modules/chat/bot';
import type {ChatOrigin} from '../src/modules/chat/directory';
import {issueFixture,response} from './issues-fixture';

test('linked people act as themselves, concurrent provider retries apply once and shared previews disclose no issue data',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const installation=await response<{id:string}>(await f.request(f.admin,'/admin/chat/installations','POST',{
    provider:'teams',name:'Поддержка инженеров',tenantId:randomUUID(),appId:randomUUID(),clientSecret:randomUUID(),
  }),201);
  const service=f.app.get(ChatBot);
  const personal:ChatOrigin={installationId:installation.id,personal:true,externalId:'demo-member',externalUser:'dir-MEMBER'};
  const shared={...personal,personal:false,externalId:'demo-shared',name:'Работа с инцидентами'};
  const run=(cmd:string,origin=personal,id=randomUUID())=>service.run(origin,id,parseChatCommand(cmd));
  assert.equal((await run('link',shared)).code,undefined);
  const proof=(await run('link')).code;
  assert.ok(proof);
  const attempts=await Promise.all([f.member,f.outsider].map(user=>f.request(user,'/chat/links','POST',{code:proof})));
  assert.deepEqual(attempts.map(r=>r.status).sort(),[201,404]);
  for (const [index,result] of attempts.entries()) {
    if (result.status!==201) continue;
    const user=index===0?f.member:f.outsider;
    const link=await response<{id:string}>(result,201);
    await response(await f.request(user,'/chat/links/'+link.id,'DELETE'),204);
  }
  const memberProof=(await run('/taskcup link')).code;
  const link=await response<{id:string}>(await f.request(f.member,'/chat/links','POST',{code:memberProof}),201);
  assert.ok(!((await run('channel SHIP',shared)).text.includes('registered')));
  const admin:ChatOrigin={...personal,externalId:'demo-admin',externalUser:'dir-ADMIN'};
  await response(await f.request(f.admin,'/chat/links','POST',{code:(await run('link',admin)).code}),201);
  assert.match((await run('channel SHIP',{...shared,externalUser:admin.externalUser})).text,/registered|добавлен/iu);
  const settings='/projects/'+f.main.id+'/chat/channels';
  const channels=await response<{items:unknown[]}>(await f.request(f.admin,settings),200);
  assert.equal(channels.items.length,1);

  const draft=await run('assist SHIP Поставка опаздывает');
  assert.match(draft.text,/Поставка опаздывает/);
  const created=await service.run(personal,randomUUID(),{kind:'create',project:'SHIP',title:'Сбой при обработке возврата',
    description:'Сообщение из обсуждения.\nПроверить тайм-аут.'});
  assert.ok(created.issue);
  const issue=await response<Issue>(await f.request(f.member,'/issues/'+created.issue.key),200);
  assert.equal(issue.authorId,f.member.id);
  assert.match(issue.description,/тайм-аут/);
  const cmd='comment '+issue.key+' Повторная обработка платежа';
  const id=randomUUID();
  const repeats=await Promise.all([run(cmd,personal,id),run(cmd,personal,id)]);
  assert.equal(repeats.filter(reply=>reply.duplicate).length,1);
  assert.equal((await f.db.pool.query('SELECT 1 FROM issue_comments WHERE issue_id=$1',[issue.id])).rowCount,1);
  assert.ok((await run('assign '+issue.key+' me')).issue);
  const options=await response<IssueOptions>(await f.request(f.member,f.options),200);
  const newStatus=options.statuses.find(status=>status.id!==issue.status.id);
  assert.ok(newStatus);
  assert.ok((await run('transition '+issue.key+' '+newStatus.id)).issue);
  const changed=await response<Issue>(await f.request(f.member,'/issues/'+issue.key),200);
  assert.equal(changed.assigneeId,f.member.id);
  assert.equal(changed.status.id,newStatus.id);
  assert.match((await service.preview(personal,created.issue.url))?.text??'',/Сбой при обработке возврата/);
  const hidden=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{
    name:'Только администратор',principals:['user:'+f.admin.id],
  }),201);
  await f.db.pool.query('UPDATE issues SET security_level_id=$1 WHERE id=$2',[hidden.id,issue.id]);
  const missingUrl=new URL('/browse/SHIP-9999',created.issue.url).href;
  assert.equal(await service.preview(personal,created.issue.url),await service.preview(personal,missingUrl));
  assert.deepEqual(await service.preview(shared,created.issue.url),await service.preview(shared,missingUrl));
  assert.deepEqual(await run('view '+issue.key),await run('view SHIP-9999'));
  await response(await f.request(f.member,'/chat/links/'+link.id,'DELETE'),204);
  assert.equal((await run('create SHIP После отключения')).issue,undefined);
});
