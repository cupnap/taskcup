import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {AuditEntry, DirectoryAssignment, Page, Project, RosterMember} from '@taskcup/shared';
import {tokenHash} from '../src/core';
import {backfillFixture} from './backfill-fixture';
import {rejected, response} from './issues-fixture';

const admin = 'd828334f-040a-4e88-b396-acf5ac54ed85';
const project = '6e1925be-a0c2-46b1-8b97-e280ca278c84';
const guests = (number: number) => '10000000-0000-0000-0000-' + String(number).padStart(12,'0');
const name = 'policies.guest_admin_roles';

test('legacy guests are restricted during a resumed cleanup and removing a guest cannot restore an old admin grant', async t => {
  const server = await backfillFixture(t, '2056', async pool => {
    await pool.query("INSERT INTO users(id,email,name,sysadmin) VALUES ($1,'guest-admin@example.test','Лариса Исаева',true)", [admin]);
    await pool.query(
      `INSERT INTO users(id,email,name)
       SELECT ('10000000-0000-0000-0000-' || lpad(n::text,12,'0'))::uuid,
         'driver' || n || '@example.test','Водитель смены № ' || n FROM generate_series(1,52) n`,
    );
    await pool.query("INSERT INTO projects(id,key,name,lead_id) VALUES ($1,'LOAD','Загрузка машин',$2)", [project,admin]);
    await pool.query("INSERT INTO project_members VALUES ($1,$2,'admin'),($1,$3,'admin'),($1,$4,'admin') ON CONFLICT DO NOTHING",
      [project,admin,guests(51),guests(52)]);
    await pool.query(
      'INSERT INTO policy_guests(user_id,project_id) SELECT id,$1 FROM users WHERE id<>$2', [project,admin],
    );
    await pool.query("INSERT INTO permission_assignments(project_id,role_id,user_id) VALUES ($1,'admin',$2)", [project,guests(51)]);
    await pool.query(`WITH team AS (
        INSERT INTO permission_groups(name) VALUES('Администраторы смены') RETURNING id
      ), members AS (
        INSERT INTO permission_group_members(group_id,user_id) SELECT id,$2 FROM team
      )
      INSERT INTO permission_assignments(project_id,role_id,group_id) SELECT $1,'admin',id FROM team`, [project,guests(51)]);
    for (const [person, token] of [[admin,'legacy-policy-admin'],[guests(51),'legacy-policy-guest'],[guests(52),'legacy-policy-removal']] as const) {
      await pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '1 day')",
        [person,tokenHash(tokenHash(token))]);
    }
  });
  const request = (token: string, path: string, method = 'GET', body?: unknown) => fetch(server.base + path, {
    method,
    headers: {cookie: 'taskcup_session=' + tokenHash(token), origin: 'http://taskcup.test', 'x-taskcup-request': '1', 'content-type': 'application/json'},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const path = '/projects/' + project;
  const read = async (token = 'legacy-policy-guest') => response<Project>(await request(token,path),200);
  const changeProject = (token: string) => request(token,path,'PATCH',{name:'Подменить название'});
  const before = await read();
  assert.equal(before.name, 'Загрузка машин');
  assert.equal(before.role,'viewer');
  const roster = () => request('legacy-policy-admin',path + '/members').then(result => response<Page<RosterMember>>(result,200));
  const assignments = () => request('legacy-policy-admin',path + '/permissions/assignments')
    .then(result => response<Page<DirectoryAssignment>>(result,200));
  const rosterBefore = await roster();
  assert.equal(rosterBefore.items.find(item => item.userId === guests(51))?.role,'viewer');
  const grantsBefore = await assignments();
  assert.deepEqual(grantsBefore.items.map(item => [item.kind,item.name]),[['group','Администраторы смены']]);
  await rejected(await changeProject('legacy-policy-guest'),403,'FORBIDDEN');
  const role = async (person: string) => (await server.db.pool.query<{role: string}>(
    'SELECT role FROM project_members WHERE project_id=$1 AND user_id=$2', [project,person],
  )).rows[0]?.role;
  assert.equal(await role(guests(51)), 'admin', 'the migration leaves old rows for the worker');
  assert.deepEqual(await server.progress(name), {last_id: null, completed: false});
  const auditPath = '/admin/audit?projectId=' + project + '&action=project.members.manage';
  await rejected(await request('legacy-policy-guest',auditPath),403,'FORBIDDEN');
  const first = server.worker();
  let progress = await server.progress(name);
  for (let i = 0; i < 100 && !progress?.last_id; i++) {
    await first.step();
    progress = await server.progress(name);
  }
  assert.deepEqual(progress, {last_id: guests(50), completed: false});
  await response(await request('legacy-policy-admin','/admin/policies/guests/' + guests(52),'PUT',{projectId:null}),200);
  assert.equal(await role(guests(52)), 'viewer');
  await read('legacy-policy-removal');
  await rejected(await changeProject('legacy-policy-removal'),403,'FORBIDDEN');
  assert.deepEqual(await read(), before);
  await first.onModuleDestroy();
  await server.fill(name, server.worker());
  assert.deepEqual(await server.progress(name), {last_id: guests(51), completed: true});
  assert.deepEqual(await read(), before);
  assert.equal(await role(guests(51)), 'viewer');
  assert.deepEqual(await roster(),rosterBefore);
  assert.deepEqual(await assignments(),grantsBefore);
  const {items} = await response<Page<AuditEntry>>(await request('legacy-policy-admin',auditPath),200);
  assert.deepEqual(items.filter(item => item.event === 'guestProjectAdminRevoked')
    .map(item => [item.via,item.objectId]).sort(), [['system',guests(51)],['system',guests(52)]]);
});
