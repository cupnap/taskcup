import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {DirectoryEntry, Page} from '@taskcup/shared';
import {projectRoleHoldersSql} from '../src/core';
import {issueFixture, rejected, response} from './issues-fixture';

test('conversion revokes direct and inherited project administration and audits each affected project', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const other = await f.project('NORTH');
  await f.db.pool.query("UPDATE project_members SET role='admin' WHERE project_id=$1 AND user_id=$2", [f.main.id, f.member.id]);
  const {rows: [group]} = await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES ('Администраторы смены') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members VALUES ($1,$2)', [group!.id, f.member.id]);
  await f.db.pool.query(`INSERT INTO permission_assignments(project_id,role_id,user_id,group_id)
    VALUES ($1,'admin',$3,NULL),($2,'admin',$3,NULL),($1,'admin',NULL,$4)`, [f.main.id, other.id, f.member.id, group!.id]);
  const assignGuest = () => f.request(f.admin, '/admin/policies/guests/' + f.member.id, 'PUT', {projectId:f.main.id});
  await response(await assignGuest(), 200);
  assert.equal((await f.db.pool.query("SELECT FROM project_members WHERE user_id=$1 AND role='admin'", [f.member.id])).rowCount, 0);
  assert.equal((await f.db.pool.query("SELECT FROM permission_assignments WHERE user_id=$1 AND role_id='admin'", [f.member.id])).rowCount, 0);
  assert.equal((await f.request(f.member, '/projects/' + f.main.id + '/permissions/directory/users')).status, 403);
  const recipients = await f.db.pool.query<{user_id:string}>(projectRoleHoldersSql('$1', '$2'), [f.main.id,'admin']);
  assert.deepEqual(recipients.rows.map(row => row.user_id), [f.admin.id]);
  await response(await assignGuest(), 200);
  const audit = await f.db.pool.query<{project_id:string}>(`SELECT project_id FROM audit_entries WHERE actor_id=$1 AND object_id=$2
    AND event='guestProjectAdminRevoked'`, [f.admin.id, f.member.id]);
  assert.deepEqual(audit.rows.map(row => row.project_id).sort(), [f.main.id, other.id].sort());
});

test('administrator role and project leadership reject guest recipients atomically', async t => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id;
  await f.db.pool.query('INSERT INTO policy_guests VALUES ($1,$2)', [f.member.id, f.main.id]);
  await rejected(await f.request(f.admin, path + '/members', 'POST', {role:'admin',userId:f.member.id}), 409, 'POLICIES_GUEST_ADMIN');
  await rejected(await f.request(f.admin, path + '/permissions/assignments', 'POST',
    {kind:'user',roleId:'admin',subjectId:f.member.id}), 409, 'POLICIES_GUEST_ADMIN');
  await rejected(await f.request(f.admin, path, 'PATCH', {leadId:f.member.id}), 409, 'POLICIES_GUEST_ADMIN');
  const {rows:[project]} = await f.db.pool.query('SELECT lead_id FROM projects WHERE id=$1', [f.main.id]);
  assert.equal(project.lead_id, f.admin.id);
  await response(await f.request(f.admin, path + '/members', 'POST', {role:'member',userId:f.member.id}), 201);
  await response(await f.request(f.admin, path + '/members', 'POST', {role:'admin',userId:f.viewer.id}), 201);
});

test('people directories with an explicit guest permission show only people in the guest project', async t => {
  const f = await issueFixture(t);
  const elsewhere = await f.project('ELSE', f.outsider);
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'member')", [elsewhere.id,f.member.id]);
  await f.db.pool.query('INSERT INTO policy_guests VALUES ($1,$2)', [f.member.id, f.main.id]);
  await f.db.pool.query(`UPDATE permission_rules SET principals=array_append(principals,$1)
    WHERE action IN ('project.members.manage','permissions.manage')`, ['user:' + f.member.id]);
  for (const path of ['/projects/candidates', '/projects/' + f.main.id + '/candidates',
    '/projects/' + f.main.id + '/permissions/directory/users', '/projects/' + f.main.id + '/permissions/directory/accounts']) {
    const directory = (person:typeof f.member, suffix='') => f.request(person, path + suffix);
    const ids = (await response<Page<DirectoryEntry>>(await directory(f.member), 200)).items.map(item => item.id);
    assert.ok(ids.includes(f.admin.id) && ids.includes(f.viewer.id), path);
    assert.ok(!ids.includes(f.outsider.id), path);
    assert.deepEqual((await response<Page<DirectoryEntry>>(await directory(f.member, '?q=Гобеленов'), 200)).items, []);
    assert.ok((await response<Page<DirectoryEntry>>(await directory(f.admin), 200)).items.some(item => item.id === f.outsider.id));
  }
});

test('guest mention suggestions and resolution respect the roster even when all authenticated users can read', async t => {
  const f = await issueFixture(t);
  const {key} = await response<{key:string}>(await f.request(f.admin,f.list,'POST',{title:'Дежурство'}), 201);
  await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'authenticated') WHERE action='issue.view'");
  await f.db.pool.query('INSERT INTO policy_guests VALUES ($1,$2)', [f.member.id,f.main.id]);
  for (const path of ['/issues/' + key + '/mentions', '/projects/' + f.main.id + '/issue-mentions']) {
    const {items} = await response<Page<DirectoryEntry>>(await f.request(f.member,path), 200);
    assert.ok(items.some(row => row.id === f.viewer.id));
    assert.ok(!items.some(row => row.id === f.outsider.id));
    const body = {ids:[f.viewer.id,f.outsider.id]};
    const found = await response<{items:DirectoryEntry[]}>(await f.request(f.member,path+'/resolve','POST',body), 200);
    assert.deepEqual(found.items.map(row => row.id), [f.viewer.id]);
  }
});
