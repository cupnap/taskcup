import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomBytes, randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import type {Issue} from '@taskcup/shared';
import type {Pool} from 'pg';
import {tokenHash} from '../src/core';
import {migrate} from '../src/migrate';
import {backfillFixture, drainBackfills} from './backfill-fixture';
import {rejected, response} from './issues-fixture';

const creatorJob = 'issue-extras.creator';
const participationJob = 'issue-extras.participation';
const attachmentJob = 'issues.attachment_count';
const first = '00000000-0000-0000-0000-000000000001';
const last = '00000000-0000-0000-0000-0000000001fe';
const snapshot = async (pool: Pool) => (await pool.query(
  `SELECT p.key,i.number,i.id,i.title,i.type_id,i.status_id,i.author_id,i.assignee_id,
    i.parent_id,i.created_at,i.updated_at FROM issues i JOIN projects p ON p.id=i.project_id
    ORDER BY p.key,i.number`,
)).rows;

test('the legacy demo seed keeps creator, votes, watchers and attachment counts while backfills resume', async t => {
  const token = randomBytes(32).toString('hex');
  const outsiderToken = randomBytes(32).toString('hex');
  const attachment = randomUUID();
  let author = '';
  let voter = '';
  let legacy: Awaited<ReturnType<typeof snapshot>> = [];
  const f = await backfillFixture(t, '1850', async pool => {
    await promisify(execFile)(process.execPath, ['--import', 'tsx', join(__dirname, '../src/seed.ts')], {
      env: {...process.env, DATABASE_URL: String(pool.options.connectionString), DEMO_ADMIN_PASSWORD: 'test-admin-password',
        DEMO_USER_PASSWORD: 'test-user-password'},
    });
    const {rows: [people]} = await pool.query<{author: string; voter: string; viewer: string}>(
      `SELECT p.lead_id AS author,o.id AS voter,v.id AS viewer FROM projects p
       JOIN users o ON o.email='oleg@taskcup.test' JOIN users v ON v.email='vera@taskcup.test' WHERE p.key='MOB'`,
    );
    assert.ok(people);
    ({author, voter} = people);
    const {rows: [outsider]} = await pool.query<{id: string}>(
      "INSERT INTO users(name,email) VALUES('Партнёр без доступа','outsider@example.test') RETURNING id",
    );
    await pool.query(`INSERT INTO sessions(user_id,token_hash,expires_at) VALUES
      ($1,$2,now()+interval '1 hour'),($3,$4,now()+interval '1 hour')`,
    [people.voter, tokenHash(token), outsider!.id, tokenHash(outsiderToken)]);
    await pool.query(`
      INSERT INTO issues(id,project_id,number,type_id,status_id,priority_id,title,author_id,assignee_id)
      SELECT ('00000000-0000-0000-0000-' || lpad(to_hex(n),12,'0'))::uuid,p.id,n,t.id,s.id,r.id,
        'Сверить старую накладную № ' || n,p.lead_id,p.lead_id
      FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
      JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
      CROSS JOIN issue_priorities r CROSS JOIN generate_series(1,510) n WHERE p.key='MOB' AND r.is_default`);
    await pool.query('INSERT INTO issue_watchers VALUES ($1,$3),($1,$4),($2,$3)', [first,last,voter,people.viewer]);
    await pool.query(`INSERT INTO issue_attachments(id,issue_id,author_id,name,content_type,size,preview) VALUES
      ($1,$2,$4,'Ведомость № 1.txt','text/plain',18,false),
      ($5,$2,$4,'Акт сверки.txt','text/plain',75,false),
      ($6,$3,$4,'Складской реестр.txt','text/plain',150,false)`, [attachment,first,last,author,randomUUID(),randomUUID()]);
    await migrate(pool, '1853');
    await pool.query('INSERT INTO issue_votes VALUES ($1,$3),($2,$4)', [first,last,voter,people.viewer]);
    legacy = await snapshot(pool);
  });
  const {pool} = f.db;
  const request = (path: string, method = 'GET', session = token) => fetch(f.base + path, {
    method, headers: {cookie: 'taskcup_session=' + session, origin: 'http://taskcup.test', 'x-taskcup-request': '1'},
  });
  const details = async (number: number) => (await response<Issue>(await request('/issues/MOB-' + number), 200)).extensions;
  const votes = async (number: number) => response<{count: number; voted: boolean}>(await request('/issues/MOB-' + number + '/votes'), 200);
  const watchers = async (number: number) => response<{count: number; watching: boolean}>(await request('/issues/MOB-' + number + '/watchers'), 200);
  const query = async (q: string, columns?: string) => {
    const params = new URLSearchParams({q: 'project = MOB AND ' + q, ...(columns && {columns})});
    const {items} = await response<{items: {id: string; values?: Record<string, unknown>}[]}>(
      await request('/query/search?' + params), 200);
    return items.map(({id, values}) => ({id, values}));
  };
  const views = async () => ({
    first: {detail: await details(1), votes: await votes(1), watchers: await watchers(1)},
    last: {detail: await details(510), votes: await votes(510), watchers: await watchers(510)},
    creator: await query('creator = "' + author + '" ORDER BY key'),
    creatorName: await query('creator = "Demo Product Lead" AND key = MOB-510'),
    voters: await query('votes > 0 ORDER BY votes DESC'),
    watching: await query('watchers > 0 ORDER BY watchers DESC'),
    participation: await query('voter IS NOT EMPTY AND watcher IS NOT EMPTY ORDER BY key'),
    attached: await query('attachments IS NOT EMPTY ORDER BY attachments DESC', 'attachments'),
  });

  assert.equal(legacy.length, 510);
  assert.deepEqual(await snapshot(pool), legacy, 'schema migrations leave seeded issue data unchanged');
  for (const name of [creatorJob, participationJob, attachmentJob]) {
    assert.deepEqual(await f.progress(name), {last_id: null, completed: false}, 'migration defers ' + name);
  }
  const constraints = async () => (await pool.query(`
    SELECT conname AS name, convalidated AS validated FROM pg_constraint
    WHERE conrelid='issues'::regclass
      AND conname IN ('issues_creator_id_fkey','issues_epic_color_check',
        'issues_epic_status_check','issue_attachment_count_nonnegative')
    ORDER BY conname`
  )).rows;
  assert.equal((await constraints()).length, 4);
  assert.ok((await constraints()).every(row => !row.validated));
  const before = await views();
  assert.deepEqual(before.first.detail?.creator, {id: author, name: 'Demo Product Lead'});
  assert.equal(before.first.detail?.attachments, 2);
  assert.equal(before.first.votes.count, 1);
  assert.deepEqual(before.first.watchers, {count: 2, watching: true});
  assert.equal(before.creator[0]?.id, first);
  assert.equal(before.creatorName[0]?.id, last);
  assert.deepEqual(before.attached.map(item => [item.id, item.values?.attachments]), [[first, 2], [last, 1]]);
  assert.deepEqual(
    await response(await request('/issues/MOB-1/votes', 'GET', outsiderToken), 404),
    await response(await request('/issues/MOB-511/votes', 'GET', outsiderToken), 404),
  );
  await rejected(await request('/issues/не-ключ/votes'), 400, 'INVALID_INPUT');

  const firstPortion = async (name: string) => {
    const worker = f.worker();
    for (let i = 0; i < 100; i++) {
      const progress = await f.progress(name);
      assert.equal(progress?.completed, false, 'legacy rows span multiple portions');
      if (progress.last_id) {
        assert.ok(progress.last_id > first && progress.last_id < last);
        return;
      }
      await worker.step();
    }
    assert.fail('backfill did not advance: ' + name);
  };

  await firstPortion(creatorJob);
  assert.deepEqual(await views(), before);
  // A reporter change on a pending row must preserve the previous creator.
  await pool.query('UPDATE issues SET author_id=$2 WHERE id=$1', [last, voter]);
  assert.deepEqual(await details(510), before.last.detail);
  await f.fill(creatorJob, f.worker());
  assert.deepEqual(await views(), before);

  await firstPortion(participationJob);
  await response(await request('/issues/MOB-1/votes', 'DELETE'), 200);
  await pool.query('DELETE FROM issue_watchers WHERE issue_id=$1 AND user_id=$2', [last,voter]);
  const whileCounting = await views();
  assert.equal(whileCounting.first.votes.count, 0);
  assert.equal(whileCounting.last.watchers.count, 0);
  await f.fill(participationJob, f.worker());
  assert.deepEqual(await views(), whileCounting);

  await firstPortion(attachmentJob);
  await pool.query('UPDATE issue_attachments SET issue_id=$2 WHERE id=$1', [attachment,last]);
  const whileAttaching = await views();
  assert.equal(whileAttaching.first.detail?.attachments, 1);
  assert.equal(whileAttaching.last.detail?.attachments, 2);
  assert.deepEqual(whileAttaching.attached.map(item => [item.id, item.values?.attachments]), [[last, 2], [first, 1]]);
  const attachmentPage = async (cursor?: string) => response<{items: {id: string}[]; nextCursor: string | null}>(
    await request('/query/search?' + new URLSearchParams({
      q: 'project = MOB AND attachments IS NOT EMPTY ORDER BY attachments DESC',
      limit: '1', ...(cursor && {cursor}),
    })), 200);
  const firstPage = await attachmentPage();
  assert.equal(firstPage.items[0]?.id, last);
  assert.ok(firstPage.nextCursor);
  await f.fill(attachmentJob, f.worker());
  assert.deepEqual(await views(), whileAttaching);
  const secondPage = await attachmentPage(firstPage.nextCursor);
  assert.equal(secondPage.items[0]?.id, first);
  assert.equal(secondPage.nextCursor, null);
  assert.deepEqual((await pool.query(`SELECT id,creator_id,votes_count,watchers_count,attachment_count
    FROM issues WHERE id=ANY($1::uuid[]) ORDER BY id`, [[first,last]])).rows, [
    {id: first, creator_id: author, votes_count: 0, watchers_count: 2, attachment_count: 1},
    {id: last, creator_id: author, votes_count: 1, watchers_count: 0, attachment_count: 2},
  ]);
  // The chosen cursor covered every legacy row, including issues with no participation.
  assert.equal((await pool.query(`SELECT FROM issues i
    WHERE i.creator_id IS DISTINCT FROM $1
       OR i.votes_count IS DISTINCT FROM (SELECT count(*) FROM issue_votes v WHERE v.issue_id=i.id)
       OR i.watchers_count IS DISTINCT FROM (SELECT count(*) FROM issue_watchers w WHERE w.issue_id=i.id)
       OR i.attachment_count IS DISTINCT FROM (SELECT count(*) FROM issue_attachments a WHERE a.issue_id=i.id)`,
  [author])).rowCount, 0);
  await pool.query('INSERT INTO issue_watchers VALUES ($1,$2) ON CONFLICT DO NOTHING', [first,voter]);
  assert.equal((await watchers(1)).count, 2);
  await pool.query("DELETE FROM project_members WHERE user_id=(SELECT id FROM users WHERE email='vera@taskcup.test')");
  await pool.query("DELETE FROM users WHERE email='vera@taskcup.test'");
  assert.equal((await watchers(1)).count, 1);
  assert.equal((await votes(510)).count, 0);
  await pool.query('DELETE FROM issues WHERE id=$1', [first]);
  assert.equal((await pool.query('SELECT FROM issue_watchers WHERE issue_id=$1', [first])).rowCount, 0);

  // Schema finalization shares the background worker and survives a restart.
  await drainBackfills(f.worker());
  const {rows: [nullable]} = await pool.query(`
    SELECT count(*)::int AS count FROM pg_attribute
    WHERE attrelid='issues'::regclass AND attname IN ('creator_id','votes_count','watchers_count','attachment_count')
      AND NOT attnotnull`);
  assert.equal(nullable?.count, 0, 'background finalization restores all four NOT NULL columns');
  assert.ok((await constraints()).every(row => row.validated), 'background finalization validates the FK and all three CHECKs');
});
