import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {defaultMailPreferences, type IssueComment} from '@taskcup/shared';
import {createGreenmailAccount,greenmailHost,greenmailImapPort,readMailbox,withMailbox} from './fixtures/greenmail';
import {eventually,mailFixture,pollInbox} from './fixtures/mail-test';
import {response} from './issues-fixture';

test('restricted comments are omitted from a queued digest after revocation, including counts and permanent links', async t => {
  const f = await mailFixture(t);
  const issue = await f.issue('Тарифы на разгрузку в ночную смену');
  await f.configureSmtp();
  // This digest isolates the original comment event from a separately routed edit.
  const preferences = {...defaultMailPreferences,digest:'daily' as const,
    events:{...defaultMailPreferences.events,commentEdited:false}};
  const member = await f.recipient(f.member,preferences);
  const viewer = await f.recipient(f.viewer,preferences);
  const path = '/issues/'+issue.key;
  await response(await f.request(f.viewer,path+'/watchers','PUT'),200);
  const {rows:[group]} = await f.db.pool.query<{id:string}>(`
    INSERT INTO permission_groups(name) VALUES('Коммерческое сопровождение рейсов') RETURNING id`);
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2),($1,$3),($1,$4)',
    [group!.id,f.admin.id,f.member.id,f.viewer.id]);
  const secret = 'Переговоры с подрядчиком: скидка 37 процентов только за вечерние рейсы.';
  const restricted = await response<IssueComment>(await f.request(f.admin,path+'/comments','POST',{
    body:secret,visibility:{type:'group',id:group!.id},
  }),201);
  const publicComment = await response<IssueComment>(await f.request(f.admin,path+'/comments','POST',{
    body:'Смена по общему графику начнётся после 22:00.',
  }),201);
  await eventually(async () => {
    const {rowCount} = await f.db.pool.query(`SELECT FROM mail_delivery d JOIN mail_digest_items i ON i.delivery_id=d.id
      JOIN mail_source_events e ON e.digest_id=i.source_id CROSS JOIN LATERAL jsonb_array_elements(e.digest_items) item
      WHERE item->>'commentId'=ANY($1::text[]) AND d.user_id=ANY($2::uuid[])`,
    [[restricted.id,publicComment.id],[f.member.id,f.viewer.id]]);
    return rowCount === 4 || undefined;
  },'Both eligible recipients must have both queued comment events');
  const changed = await response<IssueComment>(await f.request(f.admin,path+'/comments','POST',{
    body:'Публичная версия расчёта для рейса.',
  }),201);
  await eventually(async () => {
    const {rowCount} = await f.db.pool.query(`SELECT FROM mail_source_events s
      CROSS JOIN LATERAL jsonb_array_elements(s.digest_items) item
      WHERE item->>'commentId'=$1`,[changed.id]);
    return rowCount===1 || undefined;
  },'The public version must reach the digest before restricting the comment');
  const newlyPrivate = 'Закрытое приложение к расчёту, которое появилось после постановки в очередь.';
  await response(await f.request(f.admin,path+'/comments/'+changed.id,'PATCH',{
    body:newlyPrivate,version:1,visibility:{type:'group',id:group!.id},
  }),200);
  await f.db.pool.query('DELETE FROM permission_group_members WHERE group_id=$1 AND user_id=$2',[group!.id,f.viewer.id]);
  await f.db.pool.query('UPDATE mail_delivery SET available_at=clock_timestamp() WHERE digest');
  const allowed = await eventually(async () => (await readMailbox(member))[0],'Eligible recipient did not get the digest');
  const reduced = await eventually(async () => (await readMailbox(viewer))[0],'Public comment did not reach the former group member');
  for (const body of [allowed.text,String(allowed.html)]) {
    assert.ok(body?.includes(secret));
    assert.ok(body?.includes(restricted.id));
    assert.ok(!body?.includes(newlyPrivate));
    assert.ok(!body?.includes(changed.id));
  }
  for (const body of [reduced.text,String(reduced.html)]) {
    assert.ok(body?.includes(publicComment.id));
    assert.ok(!body?.includes(secret));
    assert.ok(!body?.includes(restricted.id));
    assert.ok(!/Comment added\s*(?:×|x)\s*2/i.test(body ?? ''));
  }
});

test('IMAP replies preserve the restricted audience and reject a verified sender outside it', async t => {
  const f = await mailFixture(t);
  const issue = await f.issue('Согласовать цены по ночной разгрузке');
  await f.configureSmtp();
  const member = await f.recipient(f.member,{...defaultMailPreferences,timing:'immediate'});
  const forwarded = await createGreenmailAccount();
  const inbox = await createGreenmailAccount();
  const path = '/projects/'+f.main.id+'/mail/handlers';
  const {id:handlerId} = await response<{id:string}>(await f.request(f.admin,path,'POST',{
    host:greenmailHost,port:greenmailImapPort,address:inbox.email,username:inbox.login,password:inbox.password,
    enabled:true,createIssue:false,commentOnReply:true,
  }),201);
  await f.db.pool.query("UPDATE users SET password_hash='test-identity',email=$1 WHERE id=$2",[forwarded.email,f.outsider.id]);
  await f.db.pool.query("UPDATE users SET password_hash='test-identity' WHERE id=$1",[f.member.id]);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[f.main.id,f.outsider.id]);
  await f.db.pool.query(`INSERT INTO mail_verified_addresses(user_id,email)
    SELECT id,email FROM users WHERE id=ANY($1::uuid[])`,[[f.member.id,f.outsider.id]]);
  const {rows:[group]} = await f.db.pool.query<{id:string}>(`
    INSERT INTO permission_groups(name) VALUES('Договоры с перевозчиком') RETURNING id`);
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2),($1,$3)',
    [group!.id,f.admin.id,f.member.id]);
  const commentPath='/issues/'+issue.key+'/comments';
  await response(await f.request(f.admin,commentPath,'POST',{
    body:'Предложена доплата в 14 процентов.',visibility:{type:'group',id:group!.id},
  }),201);
  const notice = await eventually(async () => (await readMailbox(member)).find(mail =>
    mail.text?.includes('Предложена доплата в 14 процентов.')), 'Eligible recipient did not get the restricted notification');
  assert.ok(notice.replyTo?.value[0]?.address,'A reply is available for a single unchanged audience');
  const inbound = (from:string, body:string) => Buffer.from([
    'From: <'+from+'>','To: <'+inbox.email+'>','Subject: Re: Loading tariff',
    'In-Reply-To: '+notice.messageId,'Message-ID: <'+randomUUID()+'@fixtures.example.test>',
    'Content-Type: text/plain; charset=utf-8','',body,
  ].join('\r\n'));
  await withMailbox(inbox,async imap => {
    assert.ok(await imap.append('INBOX',inbound(member.email,'Согласовали ставку до конца месяца.')));
    assert.ok(await imap.append('INBOX',inbound(forwarded.email,'Попытка публикации после пересылки.')));
  });
  await pollInbox(f.db.pool, handlerId);
  let observed:string[] = [];
  const outcomes = await eventually(async () => {
    const {items} = await response<{items:{code:string}[]}>(await f.request(f.admin,path+'/'+handlerId+'/log'),200);
    observed = items.map(({code})=>code);
    const codes = observed.filter(code=>code === 'MAIL_COMMENTED' || code === 'MAIL_FORBIDDEN');
    return codes.length===2 ? codes.sort() : undefined;
  },'Both replies must be handled').catch((error:unknown)=>{
    t.diagnostic('Incoming mail codes: '+observed.join(', '));
    throw error;
  });
  assert.deepEqual(outcomes,['MAIL_COMMENTED','MAIL_FORBIDDEN']);
  const stored = await f.db.pool.query<{body:string; visibility_kind:string; visibility_target:string}>(
    'SELECT body,visibility_kind,visibility_target FROM issue_comments WHERE issue_id=$1 ORDER BY created_at',[issue.id]);
  assert.deepEqual(stored.rows.map(({visibility_kind,visibility_target})=>[visibility_kind,visibility_target]),
    [['group',group!.id],['group',group!.id]]);
  assert.equal(stored.rows[1]?.body,'Согласовали ставку до конца месяца.');
});
