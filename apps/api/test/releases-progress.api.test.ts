import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Issue, Page, ReleaseVersion} from '@taskcup/shared';
import {Pool} from 'pg';
import {defaultIssueVisibility, registerIssueVisibility} from '../src/core';
import {migrate} from '../src/migrate';
import {issueFixture, rejected, response} from './issues-fixture';

test('release progress follows security, personal grants, transitions, and deletions', async t => {
  const f = await issueFixture(t);
  const root = '/projects/' + f.main.id;
  const versions = root + '/versions';
  const version = await response<ReleaseVersion>(
    await f.request(f.admin, versions, 'POST', {name: 'Раскатка складских терминалов'}), 201,
  );
  const issue = async (author: typeof f.admin, title: string, assigneeId?: string) => response<Issue>(
    await f.request(author, f.list, 'POST', {title, assigneeId, extensions: {fixVersions: [version.id]}}), 201,
  );
  const ownAndAssigned = await issue(f.member, 'Проверить штрихкод накладной', f.member.id);
  const assignedByOther = await issue(f.admin, 'Сверить маркировку партии', f.member.id);
  const authoredOnly = await issue(f.member, 'Восстановить шаблон печати');
  const restricted = await issue(f.member, 'Обновить закрытую спецификацию', f.member.id);
  const independent = await issue(f.admin, 'Настроить резервный маршрутизатор');
  const level = await response<{id: string}>(await f.request(f.admin, root + '/permission-levels', 'POST', {
    name: 'Внутренние спецификации', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + restricted.key + '/security', 'PUT', {levelId: level.id}), 204);

  const progress = async (actor: typeof f.admin, path = versions + '/' + version.id) =>
    (await response<ReleaseVersion>(await f.request(actor, path), 200)).progress;
  assert.deepEqual(await progress(f.admin), {todo: 5, inProgress: 0, done: 0});
  assert.deepEqual(await progress(f.viewer), {todo: 4, inProgress: 0, done: 0});
  const restore = registerIssueVisibility((access, actor, includeDeleted) => {
    const visible = defaultIssueVisibility(access, actor, includeDeleted);
    return {sql: `SELECT * FROM (${visible.sql}) i WHERE i.id<>$4`, values: [...visible.values, independent.id]};
  });
  try {
    assert.deepEqual(await progress(f.viewer), {todo: 3, inProgress: 0, done: 0});
  } finally {
    restore();
  }
  await f.db.pool.query(
    "UPDATE permission_rules SET principals=ARRAY['role:admin','role:viewer','author','assignee'] WHERE action='issue.view'",
  );
  assert.deepEqual(await progress(f.member), {todo: 3, inProgress: 0, done: 0});
  await f.db.pool.query("UPDATE permission_rules SET principals=array_remove(principals,'author') WHERE action='issue.view'");
  assert.deepEqual(await progress(f.member), {todo: 2, inProgress: 0, done: 0});
  await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'author') WHERE action='issue.view'");
  await f.db.pool.query("UPDATE permission_rules SET principals=array_remove(principals,'assignee') WHERE action='issue.view'");
  assert.deepEqual(await progress(f.member), {todo: 2, inProgress: 0, done: 0});
  await rejected(await f.request(f.outsider, versions + '/' + version.id), 404, 'NOT_FOUND');

  const {rows: [done]} = await f.db.pool.query<{id: string}>(
    "SELECT id FROM issue_statuses WHERE project_id=$1 AND category='done'", [f.main.id],
  );
  await response(await f.request(f.admin, '/issues/' + ownAndAssigned.key, 'PATCH', {statusId: done!.id}), 200);
  await response(await f.request(f.admin, '/issues/' + authoredOnly.key, 'DELETE'), 204);
  await f.db.pool.query('DELETE FROM issues WHERE id=$1', [independent.id]);
  await response(await f.request(f.admin, '/issues/' + assignedByOther.key, 'PATCH', {
    extensions: {fixVersions: [], affectedVersions: [version.id]},
  }), 200);
  assert.deepEqual(await progress(f.member), {todo: 0, inProgress: 0, done: 1});
  assert.deepEqual(await progress(f.admin), {todo: 1, inProgress: 0, done: 1});

  await f.db.pool.query("UPDATE issue_statuses SET category='in_progress' WHERE id=$1", [done!.id]);
  const listed = await response<Page<ReleaseVersion>>(await f.request(f.member, versions), 200);
  assert.deepEqual(listed.items[0]?.progress, {todo: 0, inProgress: 1, done: 0});
});

test('version options omit outgoing transfers and only managers see recovery links', async t => {
  const f = await issueFixture(t);
  const versions = '/projects/' + f.main.id + '/versions';
  const version = await response<ReleaseVersion>(
    await f.request(f.admin, versions, 'POST', {name: 'Резервная поставка на Север'}), 201,
  );
  const gate = await f.db.pool.connect();
  try {
    await gate.query("SELECT pg_advisory_lock(hashtext('releases.transfers'))");
    const accepted = await response<{transferId: string}>(
      await f.request(f.admin, versions + '/' + version.id, 'DELETE', {}), 202,
    );
    const list = (actor: typeof f.viewer, path: string) => f.request(actor, path)
      .then(res => response<Page<ReleaseVersion>>(res, 200));
    assert.deepEqual((await list(f.viewer, versions + '/options')).items, []);
    assert.equal((await list(f.viewer, versions + '/options?ids=' + version.id)).items[0]?.id, version.id);
    assert.equal((await list(f.viewer, versions)).items[0]?.transferId, undefined);
    assert.equal((await list(f.admin, versions)).items[0]?.transferId, accepted.transferId);
    const detail = await response<ReleaseVersion>(await f.request(f.admin, versions + '/' + version.id), 200);
    assert.equal(detail.transferId, accepted.transferId);
  } finally {
    await gate.query("SELECT pg_advisory_unlock(hashtext('releases.transfers'))");
    gate.release();
  }
});

test('release progress migration backfills existing memberships including protected and deleted issues', async () => {
  const url = new URL(process.env.DATABASE_URL!);
  assert.ok(url.pathname.endsWith('_test'));
  const admin = new Pool({connectionString: url.toString()});
  const name = 'taskcup_case_' + randomUUID().replaceAll('-', '');
  url.pathname = '/' + name;
  const db = new Pool({connectionString: url.toString()});
  try {
    await admin.query('CREATE DATABASE ' + name);
    await migrate(db, '1657');
    await db.query(`
      WITH lead AS (INSERT INTO users(name,email) VALUES('Наталья Кузнецова','release-progress@example.test') RETURNING id)
      INSERT INTO projects(key,name,lead_id) SELECT 'SHIP','Платформа доставки',id FROM lead
    `);
    await db.query(`
      WITH level AS (
        INSERT INTO permission_levels(project_id,name,principals)
        SELECT id,'Закрытые договоры',ARRAY['role:admin'] FROM projects WHERE key='SHIP'
        RETURNING id,project_id
      ), version AS (
        INSERT INTO release_versions(project_id,name,position)
        SELECT project_id,'Выпуск накладных',1 FROM level RETURNING id,project_id
      ), members AS (
        INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,assignee_id,security_level_id,deleted_at)
        SELECT p.id,n,t.id,s.id,r.id,'Накладная ' || n,p.lead_id,CASE WHEN n=2 THEN p.lead_id END,
          CASE WHEN n=2 THEN level.id END,CASE WHEN n=3 THEN now() END
        FROM projects p JOIN level ON level.project_id=p.id JOIN issue_types t ON t.project_id=p.id AND t.is_default
        JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
        JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default
        CROSS JOIN generate_series(1,4) n RETURNING id,project_id,number
      )
      INSERT INTO release_issue_versions(project_id,issue_id,field,version_id)
      SELECT m.project_id,m.id,CASE WHEN m.number=4 THEN 'affectedVersions' ELSE 'fixVersions' END,v.id
      FROM members m JOIN version v USING(project_id)
    `);
    const before = await db.query('SELECT * FROM release_issue_versions ORDER BY issue_id');
    await migrate(db);
    assert.deepEqual((await db.query('SELECT * FROM release_issue_versions ORDER BY issue_id')).rows, before.rows);
    const {rows} = await db.query(`
      SELECT relation,security_level_id IS NOT NULL AS protected,issue_count::integer AS count
      FROM release_version_progress ORDER BY relation,protected
    `);
    assert.deepEqual(rows, [
      {relation: 'author', protected: false, count: 1},
      {relation: 'both', protected: true, count: 1},
      {relation: 'project', protected: false, count: 1},
      {relation: 'project', protected: true, count: 1},
    ]);
  } finally {
    await db.end();
    await admin.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)');
    await admin.end();
  }
});
