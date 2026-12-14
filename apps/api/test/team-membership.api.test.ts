import assert from 'node:assert/strict';
import test from 'node:test';
import type {TeamProfile} from '@taskcup/shared';
import {until} from './fixtures/webhooks';
import {issueFixture, rejected, response} from './issues-fixture';

test('deactivation that starts before leave cannot strand an invite-only team', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const team = await response<TeamProfile>(await f.request(f.member,'/teams','POST',{
    name: 'Дежурные железнодорожного терминала', membership: 'invite',
  }),201);
  const profile = '/teams/' + team.id;
  const members = profile + '/members/';
  const leave = () => f.request(f.member,members + f.member.id,'DELETE');
  await response(await f.request(f.member,members + f.viewer.id,'PUT'),200);
  await response(await f.request(f.member,members + f.outsider.id,'PUT'),200);
  await f.db.pool.query('INSERT INTO policy_guests VALUES ($1,$2)',[f.outsider.id,f.main.id]);
  await rejected(await f.request(f.viewer,members + 'invalid','DELETE'),400,'INVALID_INPUT');
  await rejected(await f.request(f.outsider,members + f.member.id,'DELETE'),404,'NOT_FOUND');

  const held = await f.db.pool.connect();
  let deactivate: Promise<Response>;
  let leaving: Promise<Response>;
  try {
    await held.query('BEGIN');
    const {rows: [lock]} = await held.query<{pid:number}>(
      'SELECT pg_backend_pid() AS pid FROM users WHERE id=$1 FOR UPDATE',[f.viewer.id],
    );
    deactivate = f.request(f.admin,'/users/' + f.viewer.id,'PATCH',{active:false});
    const blockedBy = async (pid: number) => (await f.db.pool.query<{pid:number}>(
      'SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))',[pid],
    )).rows[0];
    const waiting = await until(() => blockedBy(lock!.pid), 'account deactivation did not reach the user lock');
    let left = false;
    leaving = leave().finally(() => { left = true; });
    await until(async () => left ? true : await blockedBy(waiting.pid) && true, 'leave did not reach the permission lock');
  } finally {
    await held.query('ROLLBACK');
    held.release();
  }
  await response(await deactivate,200);
  await rejected(await leaving,409,'TEAM_LAST_ACTIVE_MEMBER');
  const stillManaged = await response<TeamProfile>(await f.request(f.member,profile),200);
  assert.equal(stillManaged.canManage,true);
  assert.deepEqual(stillManaged.members.map(person => person.id),[f.member.id]);

  const replacement = await f.user('Лидия Березина');
  await rejected(await f.request(replacement,members + replacement.id,'PUT'),403,'FORBIDDEN');
  await response(await f.request(f.member,members + replacement.id,'PUT'),200);
  const left = await response<TeamProfile>(await leave(),200);
  assert.equal(left.canManage,false);
  assert.deepEqual(left.members.map(person => person.id),[replacement.id]);
  const updated = await response<TeamProfile>(await f.request(replacement,profile,'PATCH',{
    name:'Дежурные грузового терминала',
  }),200);
  assert.equal(updated.canManage,true);
});
