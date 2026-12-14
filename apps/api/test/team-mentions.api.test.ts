import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test, {type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Issue, IssueComment, Page} from '@taskcup/shared';
import {issueFixture, rejected, response, type IssueTestUser} from './issues-fixture';

const token = (id: string) => '@[team:' + id + ']';
const deliveryLock = "hashtextextended('notifications.deliver',834275)";

async function fixture(t: TestContext) {
  const f = await issueFixture(t);
  const team = async (name: string, ...members: IssueTestUser[]) => {
    const created = await response<{id: string; name: string}>(await f.request(f.admin,'/teams','POST',{name}),201);
    for (const member of members)
      await response(await f.request(f.admin,'/teams/' + created.id + '/members/' + member.id,'PUT'),200);
    return created;
  };
  const create = (description = '') => f.request(f.admin,f.list,'POST',{
    title:'Передать график в пункт выдачи', description,
  }).then(result => response<Issue>(result,201));
  const comment = (issue: Issue, body: string) =>
    f.request(f.admin,'/issues/' + issue.key + '/comments','POST',{body}).then(result => response<IssueComment>(result,201));
  const paused = async (work: () => Promise<void>) => {
    const client = await f.db.pool.connect();
    try {
      await client.query('SELECT pg_advisory_lock(' + deliveryLock + ')');
      await work();
    } finally {
      await client.query('SELECT pg_advisory_unlock(' + deliveryLock + ')');
      client.release();
    }
  };
  const delivered = async (issue: Issue) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const {rowCount} = await f.db.pool.query(
        `SELECT 1 FROM outbox_consumers c CROSS JOIN LATERAL (
           SELECT writer_xid,position FROM outbox_events e
           WHERE e.payload->>'issueId'=$1 AND type IN ('issue.created','issue.commented','issue.updated','issue.comment.edited')
           ORDER BY position DESC LIMIT 1
         ) event WHERE c.consumer='notifications.deliver' AND (c.writer_xid,c.position)>=(event.writer_xid,event.position)`,
        [issue.id],
      );
      if (rowCount) return;
      await delay(25);
    }
    assert.fail('Issue event was not delivered');
  };
  const notices = (person: IssueTestUser) => f.request(person,'/notifications').then(result =>
    response<Page<{issue: {key: string}; changes: {kind: string; count?: number; commentId?: string}[]}>>(result,200));
  return {...f,team,create,comment,paused,delivered,notices};
}

test('team mention picker and rendering respect issue visibility, team archive and guest directory restrictions', async t => {
  const f = await fixture(t);
  const team = await f.team('Смена сортировочного центра',f.member);
  const description = 'График для **' + token(team.id) + '**.';
  const issue = await f.create(description);
  const path = '/issues/' + issue.key;
  const query = '?includeTeams=true&q=' + encodeURIComponent('сортировочного');
  const entry = {id:team.id,name:team.name,kind:'team'};
  const direct = await response<Issue>(await f.request(f.viewer,path),200);
  assert.deepEqual(direct.mentions, [entry]);
  const comment = await f.comment(issue, description);
  assert.deepEqual(comment.mentions, [entry]);
  assert.deepEqual(await response(await f.request(f.member,path + '/mentions' + query),200),{
    items:[entry],nextCursor:null,
  });
  await rejected(await f.request(f.outsider,path + '/mentions' + query),404,'NOT_FOUND');
  await rejected(await f.request(f.member,path + '/mentions?includeTeams=perhaps'),400,'INVALID_INPUT');
  const draft = '/projects/' + f.main.id + '/issue-mentions';
  assert.deepEqual(await response(await f.request(f.member,draft + query),200),{items:[entry],nextCursor:null});
  assert.deepEqual(await response(await f.request(f.member,draft + '/resolve','POST',{
    ids:[f.viewer.id],teamIds:[team.id,randomUUID()],
  }),200),{items:[{id:f.viewer.id,name:'Единый Переплётчик'},entry]});
  await rejected(await f.request(f.member,draft + '/resolve','POST',{teamIds:['abc']}),400,'INVALID_INPUT');

  await f.db.pool.query('INSERT INTO policy_guests VALUES($1,$2)',[f.viewer.id,f.main.id]);
  const guest = await response<Issue>(await f.request(f.viewer,path),200);
  assert.equal(guest.mentions,undefined);
  assert.deepEqual(await response(await f.request(f.viewer,path + '/mentions' + query),200),{items:[],nextCursor:null});
  await response(await f.request(f.admin,'/teams/' + team.id,'DELETE'),204);
  const archived = await response<IssueComment>(await f.request(f.member,path + '/comments/' + comment.id),200);
  assert.equal(archived.mentions,undefined);
  assert.deepEqual(await response(await f.request(f.member,path + '/mentions/resolve','POST',{teamIds:[team.id]}),200),{items:[]});
});

test('durable team mentions deduplicate overlapping recipients and recheck archive, active users and issue access', async t => {
  const f = await fixture(t);
  const first = await f.team('Приёмка на складе',f.member,f.viewer,f.outsider);
  const second = await f.team('Контроль документов',f.member);
  const archiveBeforeDelivery = await f.team('Резервная смена',f.viewer);
  const issue = await f.create();
  await f.delivered(issue);
  const description = 'Подтвердить ' + token(first.id) + ', ' + token(second.id) + ', ' + token(first.id) + ' и @[' + f.member.id + '].';
  const path = '/issues/' + issue.key;
  await f.paused(async () => {
    await response(await f.request(f.admin,path,'PATCH',{description,descriptionVersion:issue.descriptionVersion}),200);
    await f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[f.viewer.id]);
    await f.comment(issue,'Резерв ' + token(archiveBeforeDelivery.id));
    await response(await f.request(f.admin,'/teams/' + archiveBeforeDelivery.id,'DELETE'),204);
  });
  await f.delivered(issue);
  await f.db.pool.query('UPDATE users SET active=true WHERE id=$1',[f.viewer.id]);
  const member = await f.notices(f.member);
  assert.deepEqual(member.items.map(({changes}) => changes),[[{kind:'mentioned'}]]);
  assert.deepEqual((await f.notices(f.viewer)).items,[]);
  assert.deepEqual((await f.notices(f.outsider)).items,[]);
  const comment = await f.comment(issue,'Напомнить ' + token(second.id) + ', пример `' + token(first.id) + '`.');
  await response(await f.request(f.admin,path + '/comments/' + comment.id,'PATCH', {
    body:'Напомнить ещё раз ' + token(second.id) + ' и пример \\' + token(first.id) + '.', version:comment.version,
  }),200);
  await f.delivered(issue);
  const latest = await f.notices(f.member);
  assert.deepEqual(latest.items.flatMap(({changes}) => changes),[{kind:'mentioned',count:2}]);
  const recorded = await f.db.pool.query<{changes: unknown[]}>(
    `SELECT c.changes FROM notification_changes c
     JOIN notifications n ON n.id=c.notification_id WHERE n.issue_id=$1 AND n.user_id=$2
     ORDER BY c.event_position`, [issue.id,f.member.id]);
  assert.deepEqual(recorded.rows.map(row => row.changes),[[{kind:'mentioned'}],[{kind:'mentioned',commentId:comment.id}]]);
  const {rows} = await f.db.pool.query<{type: string; teams: string[] | null}>(
    `SELECT type,payload->'mentionTeamIds' teams FROM outbox_events
     WHERE payload->>'issueId'=$1 AND type IN ('issue.updated','issue.commented','issue.comment.edited') ORDER BY position`,[issue.id]);
  assert.deepEqual(rows,[
    {type:'issue.updated',teams:[first.id,second.id]},
    {type:'issue.commented',teams:[archiveBeforeDelivery.id]},
    {type:'issue.commented',teams:[second.id]},
    {type:'issue.comment.edited',teams:null},
  ]);
});
