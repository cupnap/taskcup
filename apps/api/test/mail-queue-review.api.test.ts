import assert from 'node:assert/strict';
import {test} from 'node:test';
import {defaultMailPreferences, type BulkTask, type Issue, type IssueComment, type IssueOptions, type ProjectNotificationScheme} from '@taskcup/shared';
import {eventually, mailFixture as configureMailFixture} from './fixtures/mail-test';
import {readMailbox} from './fixtures/greenmail';
import {response} from './issues-fixture';

test('spam: a project member fires a custom event 25 times', async t => {
  const f = await configureMailFixture(t);
  await f.recipient(f.viewer, {...defaultMailPreferences, timing: 'immediate'});
  await f.configureSmtp();
  const custom = await response<{id: string}>(await f.request(f.admin, '/notifications/custom-events', 'POST',
    {name: 'Проба рассылки', description: ''}), 201);
  const scheme = '/projects/' + f.main.id + '/notification-scheme';
  const current = await response<ProjectNotificationScheme>(await f.request(f.admin, scheme), 200);
  await response(await f.request(f.admin, scheme, 'PATCH', {schemeId: current.scheme.id, version: current.scheme.version,
    projectVersion: current.projectVersion, rules: {['custom:' + custom.id]: ['user:' + f.viewer.id]}}), 200);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Проверка рассылки'}), 201);
  const statuses: number[] = [];
  for (let n = 0; n < 25; n++)
    statuses.push((await f.request(f.member, '/issues/' + issue.key + '/notification-events', 'POST', {eventId: custom.id})).status);
  await response(await f.request(f.admin,'/issues/' + issue.key,'PATCH',{title:'Проверка журнала событий'}),200);
  const {rows:[barrier]} = await f.db.pool.query<{id:string}>(`SELECT id FROM outbox_events
    WHERE type='issue.updated' AND payload->>'issueId'=$1 ORDER BY position DESC LIMIT 1`,[issue.id]);
  await waitForMail(f,barrier!.id);
  const count = Number((await f.db.pool.query(
    'SELECT count(*) FROM mail_delivery WHERE user_id=$1 AND issue_id=$2',[f.viewer.id,issue.id])).rows[0].count);
  const changes = Number((await f.db.pool.query(
    'SELECT count(*) FROM notification_changes WHERE user_id=$1', [f.viewer.id])).rows[0].count);
  console.log('spam statuses', JSON.stringify(statuses), 'mail rows', count, 'in-app changes', changes);
  assert.equal(count, 0, 'mail rows for one recipient: ' + count);
  assert.equal(changes, 0);
  assert.ok(statuses.every(status => status === 404));
});

test('cascade: deleting a parent with 15 sub-tasks', async t => {
  const f = await configureMailFixture(t);
  const inbox = await f.recipient(f.viewer);
  await f.configureSmtp();
  const scheme = '/projects/' + f.main.id + '/notification-scheme';
  const current = await response<ProjectNotificationScheme>(await f.request(f.admin, scheme), 200);
  await response(await f.request(f.admin, scheme, 'PATCH', {schemeId: current.scheme.id, version: current.scheme.version,
    projectVersion: current.projectVersion, rules: {deleted: ['user:' + f.viewer.id]}}), 200);
  const {types} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const subtask = types.find(type => type.subtask)!;
  const parent = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Родитель'}), 201);
  for (let n = 0; n < 15; n++)
    await response(await f.request(f.admin, f.list, 'POST', {title: 'Подзадача ' + n, parentId: parent.id, typeId: subtask.id}), 201);
  const mutedParent = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title:'Закрытая поставка'}),201);
  await response(await f.request(f.admin, f.list, 'POST', {
    title:'Заявка на пропуск',parentId:mutedParent.id,typeId:subtask.id,
  }),201);
  await response(await f.request(f.admin, '/issues/' + mutedParent.key + '?notify=письмо','DELETE'),400);
  await response(await f.request(f.admin, '/issues/' + mutedParent.key + '?notify=false','DELETE'),204);
  const removed = await f.request(f.admin, '/issues/' + parent.key, 'DELETE');
  assert.equal(removed.status,204);
  const {rows:[anchor]} = await f.db.pool.query<{id:string}>(`SELECT id FROM outbox_events WHERE
    type='issue.deleted' AND payload->>'issueId'=$1`,[parent.id]);
  await waitForMail(f,anchor!.id);
  const {rows} = await f.db.pool.query<{items:{kind:string;issueId:string}[]}>(`
    SELECT items FROM mail_delivery WHERE user_id=$1 AND items @> '[{"kind":"deleted"}]'
  `,[f.viewer.id]);
  console.log('cascade delete mail rows', rows.length);
  assert.equal(rows.length,1);
  assert.equal(rows[0]!.items.length,16);
  assert.ok(rows[0]!.items.some(item => item.issueId === parent.id));
  const messages = await eventually(async () => {
    const received = await readMailbox(inbox);
    return received.length ? received : undefined;
  },'The cascade summary did not reach the mailbox');
  assert.equal(messages.length,1);
  assert.equal(messages[0]?.subject,'Work item updates');
  assert.match(messages[0]?.text ?? '',/Родитель/);
  assert.match(messages[0]?.text ?? '',/Подзадача 14/);
  assert.doesNotMatch(messages[0]?.text ?? '',/Закрытая поставка|Заявка на пропуск/);
});

type Fixture = Awaited<ReturnType<typeof configureMailFixture>>;

// Bulk completions are routed by their own durable subscriber, independent of the notification one.
async function waitForMail(f: Fixture, id: string, consumer = 'mail.enqueue') {
  await eventually(async () => {
    const result = await f.db.pool.query(`SELECT FROM outbox_consumers c JOIN outbox_events e ON e.id=$1
      WHERE c.consumer=$2 AND (c.writer_xid,c.position)>=(e.writer_xid,e.position)`,[id,consumer]);
    return result.rowCount ? true : undefined;
  },'Mail outbox has not delivered ' + id);
}

test('bulk: a notifying edit queues one summary, a muted edit queues none', async t => {
  const f = await configureMailFixture(t);
  await f.recipient(f.member,{...defaultMailPreferences,timing:'immediate'});
  await f.configureSmtp();
  const first = await f.issue('Проверить отчёт перевозчика');
  const second = await f.issue('Сверить ведомость груза');
  for (const notify of [false,true]) {
    const {id} = await response<BulkTask>(await f.request(f.admin,'/bulk/tasks','POST',{
      notify, selection:{issues:[first.id,second.id]},
      operation:{kind:'edit', fields:{title:notify ? 'Подтвердить выдачу' : 'Уточнить номер накладной'}},
    }),202);
    const anchor = await eventually(async () => (await f.db.pool.query<{id:string}>(`SELECT id FROM outbox_events
      WHERE type='bulk.completed' AND payload->>'taskId'=$1`,[id])).rows[0],'Bulk edit did not finish');
    await waitForMail(f,anchor.id,'mail.enqueue.bulk');
    assert.equal((await response<BulkTask>(await f.request(f.admin,'/bulk/tasks/' + id),200)).succeeded,2);
    const {rows} = await f.db.pool.query<{items:{issueId:string}[]}>(`
      SELECT items FROM mail_delivery WHERE user_id=$1 AND items @> '[{"kind":"updated"}]'
    `,[f.member.id]);
    assert.equal(rows.length,Number(notify));
    if (notify) assert.deepEqual(rows[0]!.items.map(item => item.issueId).sort(),[first.id,second.id].sort());
  }
});

test('restricted comments: edits and removals reach the audience only', async t => {
  const f = await configureMailFixture(t);
  const prefs = {...defaultMailPreferences,timing:'immediate' as const,events:{
    ...defaultMailPreferences.events,created:false,commented:false,
  }};
  const approved = await f.user('Контролёр договора');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[f.main.id,approved.id]);
  const {rows:[group]} = await f.db.pool.query<{id:string}>(`
    INSERT INTO permission_groups(name) VALUES('Согласование смет') RETURNING id`);
  await f.db.pool.query('INSERT INTO permission_group_members VALUES($1,$2),($1,$3),($1,$4)',
    [group!.id,f.admin.id,f.member.id,approved.id]);
  const revokedInbox = await f.recipient(f.member,prefs);
  const approvedInbox = await f.recipient(approved,prefs);
  const viewerInbox = await f.recipient(f.viewer,prefs);
  await f.configureSmtp();
  await f.db.pool.query("UPDATE mail_smtp SET retry_after=now()+interval '1 hour'");
  const scheme = '/projects/' + f.main.id + '/notification-scheme';
  const current = await response<ProjectNotificationScheme>(await f.request(f.admin,scheme),200);
  const recipients = [f.viewer.id,f.member.id,approved.id].map(id => 'user:' + id);
  await response(await f.request(f.admin,scheme,'PATCH',{
    schemeId:current.scheme.id,version:current.scheme.version,projectVersion:current.projectVersion,
    rules:{commentEdited:recipients,commentDeleted:recipients},
  }),200);
  const issue = await f.issue('Проверить стоимость перевозки');
  const path = '/issues/' + issue.key + '/comments';
  const comment = await response<IssueComment>(await f.request(f.admin,path,'POST',{
    body:'Закрытая смета',visibility:{type:'group',id:group!.id},
  }),201);
  await response(await f.request(f.admin,path + '/' + comment.id,'PATCH',{
    version:comment.version,body:'Уточнённая цена перевозки',
  }),200);
  const delivered = async (type: string) => {
    const {rows:[event]} = await f.db.pool.query<{id:string}>(`SELECT id FROM outbox_events
      WHERE type=$1 AND payload->>'commentId'=$2`,[type,comment.id]);
    await waitForMail(f,event!.id);
  };
  await delivered('issue.comment.edited');
  await response(await f.request(f.admin,path + '/' + comment.id,'DELETE'),204);
  await delivered('issue.comment.deleted');
  const {rows} = await f.db.pool.query<{user_id:string; kind:string}>(`
    SELECT user_id, item->>'kind' AS kind FROM mail_delivery d CROSS JOIN LATERAL jsonb_array_elements(d.items) item
    WHERE d.issue_id=$1 AND item->>'kind' IN ('commentEdited','commentDeleted') ORDER BY kind, user_id`,[issue.id]);
  const expected = ['commentDeleted','commentEdited'].flatMap(kind =>
    [f.member.id,approved.id].sort().map(user_id => ({user_id,kind})));
  assert.deepEqual(rows,expected);

  await f.db.pool.query('DELETE FROM permission_group_members WHERE group_id=$1 AND user_id=$2',[group!.id,f.member.id]);
  await f.db.pool.query('UPDATE mail_smtp SET retry_after=NULL');
  await eventually(async () => {
    const jobs = await f.queue(issue.id);
    return jobs.length === 4 && jobs.every(({state}) => ['sent','skipped'].includes(state)) ? jobs : undefined;
  },'The restored SMTP worker did not finish all four jobs');
  const messages = await readMailbox(approvedInbox);
  assert.equal(messages.length,1);
  assert.match(messages[0]?.text ?? '',/Comment deleted/);
  assert.doesNotMatch(messages[0]?.text ?? '',/Закрытая смета|Уточнённая цена перевозки/);
  assert.deepEqual(await readMailbox(revokedInbox),[]);
  assert.deepEqual(await readMailbox(viewerInbox),[]);
});
