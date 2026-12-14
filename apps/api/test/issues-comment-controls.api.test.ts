import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {setTimeout as pause} from 'node:timers/promises';
import {AccessService,tokenHash} from '../src/core';
import type {Issue, IssueActivityItem, IssueComment, Page} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

const fixture = async (t: Parameters<typeof issueFixture>[0]) => {
  const f = await issueFixture(t);
  const {key} = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Эстафета смен на терминале'}),201);
  const issue = '/issues/'+key;
  const path = issue+'/comments';
  const add = async (body:string, internal = false) => response<IssueComment>(await f.request(f.member,path,'POST',{
    body, ...(internal && {visibility:{type:'internal'}}),
  }),201);
  return {...f,issue,path,add};
};

test('pins precede chronology, keysets respect comment sort and hidden pins remain invisible',async t => {
  const f = await fixture(t);
  const old = await f.add('Накладные до 11:00');
  const second = await f.add('Зона разгрузки № 4');
  const privateNote = await f.add('Запрос на пересмотр тарифа',true);
  const pin = (id:string) => f.path+'/'+id+'/pin';
  await rejected(await f.request(f.viewer,pin(old.id),'PUT'),403,'FORBIDDEN');
  assert.equal((await response<IssueComment>(await f.request(f.member,pin(second.id),'PUT'),200)).pinned,true);
  assert.equal((await response<IssueComment>(await f.request(f.admin,pin(privateNote.id),'PUT'),200)).pinned,true);
  const page = async (order:string,cursor?:string) => response<Page<IssueActivityItem>>(
    await f.request(f.viewer,f.issue+'/activity?'+new URLSearchParams({kind:'comments',order,limit:'1',...(cursor && {cursor})})),200);
  const oldest = await page('oldest');
  assert.deepEqual(oldest.items.map(item=>item.id),[second.id]);
  assert.deepEqual((await page('oldest',oldest.nextCursor!)).items.map(item=>item.id),[old.id]);
  await rejected(await f.request(f.viewer,f.issue+'/activity?'+new URLSearchParams({kind:'comments',order:'newest',cursor:oldest.nextCursor!})),400,'INVALID_INPUT');
  assert.equal((await response<IssueComment>(await f.request(f.member,pin(second.id),'DELETE'),200)).pinned,false);
  assert.deepEqual((await page('oldest')).items.map(item=>item.id),[old.id]);
  assert.deepEqual((await page('newest')).items.map(item=>item.id),[second.id]);
  const absent = await response(await f.request(f.viewer,pin(randomUUID()),'PUT'),404);
  assert.deepEqual(await response(await f.request(f.viewer,pin(privateNote.id),'PUT'),404),absent);
  await rejected(await f.request(f.member,f.path+'?order=мусор'),400,'INVALID_INPUT');
});

test('reactions are per account, idempotent under concurrency and respect comment visibility',async t => {
  const f = await fixture(t);
  const common = await f.add('Приёмка завершена');
  const hidden = await f.add('Просьба сверить кадровые изменения',true);
  const react = (id:string,reaction = 'heart') => f.path+'/'+id+'/reactions/'+reaction;
  const requests = await Promise.all([f.member,f.member,f.viewer].map(who => f.request(who,react(common.id),'PUT')));
  for (const result of requests) await response<IssueComment>(result,200);
  const read = async (who:typeof f.admin) => (await response<IssueComment>(await f.request(who,f.path+'/'+common.id),200)).reactions;
  assert.deepEqual(await read(f.admin),[{reaction:'heart',count:2,reacted:false}]);
  assert.deepEqual(await read(f.viewer),[{reaction:'heart',count:2,reacted:true}]);
  const removed = await response<IssueComment>(await f.request(f.viewer,react(common.id),'DELETE'),200);
  assert.deepEqual(removed.reactions,[{reaction:'heart',count:1,reacted:false}]);
  await response(await f.request(f.viewer,react(common.id),'DELETE'),200);
  await rejected(await f.request(f.viewer,react(common.id,'случайная'),'PUT'),400,'INVALID_INPUT');
  await rejected(await f.request(f.viewer,react(hidden.id),'PUT'),404,'NOT_FOUND');
  await rejected(await f.request(f.outsider,react(common.id),'PUT'),404,'NOT_FOUND');
  await response(await f.request(f.member,f.path+'/'+common.id,'DELETE'),204);
  await rejected(await f.request(f.member,react(common.id),'PUT'),404,'NOT_FOUND');
  assert.equal((await f.db.pool.query('SELECT FROM issue_comment_reactions WHERE comment_id=$1',[common.id])).rowCount,0);
  const events = await f.db.pool.query("SELECT FROM outbox_events WHERE type='comment.reaction.changed' AND payload->>'commentId'=$1",[common.id]);
  assert.equal(events.rowCount,3);
});

test('the expanded palette accepts a single Unicode emoji and canonicalizes popular aliases',async t => {
  const f = await fixture(t);
  const comment = await f.add('Модуль отгрузки готов к запуску');
  const react = (emoji:string) => f.path+'/'+comment.id+'/reactions/'+encodeURIComponent(emoji);
  await response(await f.request(f.member,react('🚀'),'PUT'),200);
  await response(await f.request(f.viewer,react('👍'),'PUT'),200);
  const result = await response<IssueComment>(await f.request(f.viewer,react('thumbs-up'),'PUT'),200);
  assert.deepEqual(result.reactions,[{reaction:'thumbs-up',count:1,reacted:true},{reaction:'🚀',count:1,reacted:false}]);
  await response(await f.request(f.member,react('👩‍🔧'),'PUT'),200);
  await rejected(await f.request(f.member,react('🚀✅'),'PUT'),400,'INVALID_INPUT');
});


test('a blocked reaction rechecks credential and group membership before committing',async t => {
  for (const change of ['credential','membership'] as const) await t.test(change,async t => {
    const f = await fixture(t);
    const {rows:[group]} = await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES('Закупки терминала') RETURNING id");
    await f.db.pool.query('INSERT INTO permission_group_members VALUES ($1,$2),($1,$3)',[group!.id,f.member.id,f.viewer.id]);
    const comment = await response<IssueComment>(await f.request(f.member,f.path,'POST',{
      body:'Новая смета передана группе закупок.',visibility:{type:'group',id:group!.id},
    }),201);
    const {secret} = await response<{secret:string}>(await f.request(f.viewer,'/profile/tokens','POST',{
      name:'Локальный клиент терминала',scopes:['write'],
    }),201);
    const writer = await f.db.pool.connect();
    try {
      await writer.query('BEGIN');
      await f.app.get(AccessService).lockPermissionChanges(writer);
      const url = f.path+'/'+comment.id+'/reactions/eyes';
      const waiting = fetch(f.base+url,{method:'PUT',headers:{authorization:'Bearer '+secret}});
      for (let n=0;;n++) {
        const blocked = await writer.query(`SELECT FROM pg_stat_activity WHERE datname=current_database()
          AND wait_event_type='Lock' AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`);
        if (blocked.rowCount) break;
        assert.ok(n<200,'reaction did not begin waiting for the permission lock');
        await pause(10);
      }
      if (change === 'credential') await writer.query('UPDATE api_tokens SET revoked_at=now() WHERE token_hash=$1',[tokenHash(secret)]);
      else await writer.query('DELETE FROM permission_group_members WHERE group_id=$1 AND user_id=$2',[group!.id,f.viewer.id]);
      await writer.query('COMMIT');
      await rejected(await waiting,change === 'credential' ? 401 : 404,change === 'credential' ? 'UNAUTHENTICATED' : 'NOT_FOUND');
      assert.deepEqual((await response<IssueComment>(await f.request(f.member,f.path+'/'+comment.id),200)).reactions,[]);
      await response(await f.request(f.member,url,'PUT'),200);
    } finally {
      await writer.query('ROLLBACK');
      writer.release();
    }
  });
});

test('comment controls document body and path types and require a write token for changes',async t => {
  const f = await fixture(t);
  const comment = await f.add('Планируем инвентаризацию.');
  const {secret} = await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
    name:'Планирование терминала',scopes:['read'],
  }),201);
  const endpoint = f.path+'/'+comment.id+'/reactions/heart';
  await rejected(await fetch(f.base+endpoint,{method:'PUT',headers:{authorization:'Bearer '+secret}}),403,'FORBIDDEN');
  const doc = await response<{paths:Record<string,Record<string,{'x-token-scopes':string[];parameters:{name:string;schema:unknown}[]}>>}>(
    await f.request(f.admin,'/openapi.json'),200);
  const prefix = '/issues/{issueKey}/comments';
  for (const action of ['pin','reactions/{reaction}']) {
    const operations = doc.paths[prefix+'/{commentId}/'+action]!;
    for (const verb of ['put','delete']) assert.deepEqual(operations[verb]?.['x-token-scopes'],['write']);
    assert.ok(operations.put?.parameters.some(param => param.name === 'commentId' && param.schema));
  }
  assert.ok(doc.paths[prefix]?.get?.parameters.some(param => param.name === 'order'));
});
