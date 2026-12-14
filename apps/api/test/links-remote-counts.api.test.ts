import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {backfillReady, tokenHash} from '../src/core';
import {backfillFixture} from './backfill-fixture';
import {issueFixture, response} from './issues-fixture';

const job = 'links.remote_counts';
type Link = {id: string; url: string; title: string; kind: string; display: string; version: number};

test('changing the kind of a counted remote link writes the issue once and preserves its total', async t => {
  const f = await issueFixture(t);
  const {id, key} = await response<{id: string; key: string}>(await f.request(f.member, f.list, 'POST', {
    title: 'Документы рейса №42',
  }), 201);
  const path = '/issues/' + key + '/external-links';
  const link = await response<Link>(await f.request(f.member, path, 'POST', {
    url: 'https://carrier.example.test/manifests/42', title: 'Накладная', kind: 'link', display: 'url',
  }), 201);
  const {pool} = f.db;
  await pool.query(`
    CREATE TABLE link_count_writes (seq int GENERATED ALWAYS AS IDENTITY, issue_id uuid, total int, pages int, designs int);
    CREATE FUNCTION track_link_count_write() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO link_count_writes(issue_id,total,pages,designs)
      VALUES(NEW.id,NEW.external_link_count,NEW.linked_page_count,NEW.linked_design_count);
      RETURN NULL;
    END;
    $$;
    CREATE TRIGGER count_link_writes AFTER UPDATE OF external_link_count, linked_page_count, linked_design_count ON issues
      FOR EACH ROW EXECUTE FUNCTION track_link_count_write();`);
  let version = link.version;
  const writes = [];
  for (const [kind, pages, designs] of [['page', 1, 0], ['design', 0, 1], ['link', 0, 0]] as const) {
    const url = kind === 'design' ? 'https://www.figma.com/design/Ab12Cd34Ef/Loading' : link.url;
    const updated = await response<Link>(await f.request(f.member, path + '/' + link.id, 'PUT', {
      url, title: link.title, kind, display: link.display, version,
    }), 200);
    version = updated.version;
    writes.push({total: 1, pages, designs});
    const recorded = await pool.query('SELECT total,pages,designs FROM link_count_writes WHERE issue_id=$1 ORDER BY seq', [id]);
    assert.deepEqual(recorded.rows, writes, 'each kind change must write its final counts once');
  }
  await response(await f.request(f.member, path + '/' + link.id, 'PUT', {
    url: link.url, title: 'Накладная с печатью', kind: 'link', display: link.display, version,
  }), 200);
  const recorded = await pool.query('SELECT total,pages,designs FROM link_count_writes WHERE issue_id=$1 ORDER BY seq', [id]);
  assert.deepEqual(recorded.rows, writes, 'editing only the title does not write the counts');
});

test('parallel removals and kind changes of legacy links preserve the pending counters', async t => {
  const f = await issueFixture(t);
  const {id, key} = await response<{id: string; key: string}>(await f.request(f.member, f.list, 'POST', {
    title: 'Старые накладные перевозчика',
  }), 201);
  const {pool} = f.db;
  const {rows: links} = await pool.query<{id: string}>(`
    INSERT INTO issue_remote_links(issue_id,global_id,data,kind,display,counted)
    SELECT $1,'carrier::' || n,jsonb_build_object('object',jsonb_build_object('url',
      'https://carrier.example.test/manifests/' || n,'title','Накладная №' || n)),
      CASE WHEN n%2=0 THEN 'page' ELSE 'design' END,'url',false
    FROM generate_series(1,8) n ORDER BY n RETURNING id`, [id]);
  const pending = () => pool.query('SELECT external,pages,designs FROM links_pending_counts WHERE issue_id=$1', [id]);
  assert.deepEqual((await pending()).rows, [{external: 8, pages: 4, designs: 4}]);

  const path = '/issues/' + key;
  const responses = await Promise.all(links.map((link, index) => index < 4
    ? f.request(f.member, path + '/remote-links/' + link.id, 'DELETE')
    : f.request(f.member, path + '/external-links/' + link.id, 'PUT', {
      title: 'Накладная с отметкой склада', url: 'https://carrier.example.test/receipts/' + (index + 1),
      kind: 'link', display: 'url', version: 1,
    })));
  for (const [index, result] of responses.entries()) await response(result, index < 4 ? 204 : 200);
  assert.deepEqual((await pending()).rows, [{external: 4, pages: 0, designs: 0}]);
  const counted = await pool.query('SELECT external_link_count,linked_page_count,linked_design_count FROM issues WHERE id=$1', [id]);
  assert.deepEqual(counted.rows, [{external_link_count: 0, linked_page_count: 0, linked_design_count: 0}]);
});

test('remote links that predate the link counts are counted by a background fill with the same TQL answers', async t => {
  const token = randomBytes(32).toString('hex');
  const f = await backfillFixture(t, '4029', async pool => {
    await promisify(execFile)(process.execPath, ['--import', 'tsx', join(__dirname, '../src/seed.ts')], {
      env: {...process.env, DATABASE_URL: String(pool.options.connectionString), DEMO_ADMIN_PASSWORD: 'test-admin-password',
        DEMO_USER_PASSWORD: 'test-user-password'},
    });
    const {rows: [lead]} = await pool.query<{id: string}>("SELECT lead_id AS id FROM projects WHERE key='MOB'");
    await pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",
      [lead!.id, tokenHash(token)]);
    await pool.query(`
      INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
      SELECT p.id,n,t.id,s.id,r.id,'Рейс № ' || n || ': сверить документы перевозчика',p.lead_id
      FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
      JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
      CROSS JOIN issue_priorities r CROSS JOIN generate_series(1001,1515) n WHERE p.key='MOB' AND r.is_default`);
    // Already stored remote links: three on MOB-1001 and one on each later issue, more than one fill portion.
    await pool.query(`
      INSERT INTO issue_remote_links(issue_id,global_id,data)
      SELECT i.id,'carrier::' || i.number || '::' || copy,jsonb_build_object('object',jsonb_build_object(
        'url','https://carrier.example.test/manifests/' || i.number || '/' || copy,'title','Накладная перевозчика № ' || i.number))
      FROM issues i JOIN projects p ON p.id=i.project_id AND p.key='MOB'
      CROSS JOIN generate_series(1,3) copy WHERE i.number BETWEEN 1001 AND 1515 AND (copy=1 OR i.number=1001)`);
  });
  const {pool} = f.db;
  const request = (path: string, method = 'GET', body?: unknown) => fetch(f.base + path, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: {cookie: 'taskcup_session=' + token, origin: 'http://taskcup.test', 'x-taskcup-request': '1', 'content-type': 'application/json'},
  });
  const search = async (q: string) => {
    const result = await response<{items: {key: string}[]; count: number}>(await request('/query/search?' +
      new URLSearchParams({q: 'project = MOB AND ' + q, limit: '5'})), 200);
    return {keys: result.items.map(item => item.key), count: result.count};
  };
  const views = async () => ({
    three: await search('externalLinkCount = 3'),
    one: await search('externalLinkCount = 1 ORDER BY externalLinkCount DESC, key DESC'),
    none: await search('key in (MOB-1001, MOB-1002, MOB-1513, MOB-1514, MOB-1515) AND externalLinkCount = 0 ORDER BY key'),
    pages: await search('linkedPageCount > 0 ORDER BY key'),
    designs: await search('design[totalCount] = 1 ORDER BY key'),
  });
  const links = async (key: string) => (await response<{items: Link[]}>(await request('/issues/' + key + '/external-links'), 200)).items;

  const before = await views();
  assert.deepEqual(before.three, {keys: ['MOB-1001'], count: 1});
  assert.deepEqual(before.one, {keys: ['MOB-1515', 'MOB-1514', 'MOB-1513', 'MOB-1512', 'MOB-1511'], count: 514});
  assert.deepEqual(before.none, {keys: [], count: 0});
  assert.deepEqual(await f.progress(job), {last_id: null, completed: false}, 'the migration defers the count fill');
  assert.equal((await pool.query('SELECT FROM issue_remote_links WHERE NOT counted')).rowCount, 517);

  const worker = f.worker();
  for (let portion = 0; !(await f.progress(job))?.last_id; portion++) {
    assert.ok(portion < 100, 'the fill did not advance');
    await worker.step();
  }
  assert.equal((await f.progress(job))?.completed, false, 'legacy links span more than one portion');
  assert.deepEqual(await views(), before);

  // Edits on links the fill has not reached yet: one becomes a page, another is removed, and a design is added.
  const {rows: [renamed, removed]} = await pool.query<{id: string; url: string; number: number}>(
    `SELECT r.id,r.data->'object'->>'url' AS url,i.number FROM issue_remote_links r JOIN issues i ON i.id=r.issue_id
     WHERE NOT r.counted AND i.number BETWEEN 1002 AND 1515 ORDER BY i.number DESC LIMIT 2`);
  assert.ok(renamed && removed);
  await response(await request('/issues/MOB-' + renamed.number + '/external-links/' + renamed.id, 'PUT', {
    title: 'Регламент рейса', url: renamed.url, kind: 'page', display: 'url', version: 1,
  }), 200);
  await response(await request('/issues/MOB-' + removed.number + '/remote-links/' + removed.id, 'DELETE'), 204);
  await response(await request('/issues/MOB-1001/external-links', 'POST', {
    title: 'Схема погрузки', url: 'https://www.figma.com/design/Ab12Cd34Ef/Loading', kind: 'design', display: 'url',
  }), 201);
  const whileFilling = await views();
  assert.deepEqual(whileFilling.three, {keys: [], count: 0});
  assert.equal(whileFilling.one.count, 513);
  assert.deepEqual(whileFilling.pages, {keys: ['MOB-' + renamed.number], count: 1});
  assert.deepEqual(whileFilling.designs, {keys: ['MOB-1001'], count: 1});
  assert.deepEqual((await search('externalLinkCount = 4')).keys, ['MOB-1001']);
  assert.deepEqual((await search('key = MOB-' + removed.number + ' AND externalLinkCount = 0')).keys, ['MOB-' + removed.number]);

  const orderedPage = async (cursor?: string) => {
    const params = new URLSearchParams({
      q: 'project = MOB AND externalLinkCount > 0 ORDER BY externalLinkCount DESC',
      limit: '1',
    });
    if (cursor) params.set('cursor', cursor);
    return response<{items: {key: string}[]; count: number; nextCursor: string | null}>(
      await request('/query/search?' + params), 200);
  };
  assert.equal(backfillReady(job), false);
  const firstPage = await orderedPage();
  assert.deepEqual(firstPage.items.map(({key}) => key), ['MOB-1001']);
  assert.equal(firstPage.count, 514);
  assert.ok(firstPage.nextCursor);
  const pendingSecond = await orderedPage(firstPage.nextCursor);
  assert.equal(pendingSecond.items.length, 1);
  assert.equal(pendingSecond.count, 514);

  // A restarted worker resumes from the stored cursor.
  await f.fill(job, f.worker());
  assert.equal(backfillReady(job), true);
  assert.deepEqual(await orderedPage(firstPage.nextCursor), pendingSecond);
  assert.deepEqual(await views(), whileFilling);
  assert.equal((await pool.query('SELECT FROM issue_remote_links WHERE NOT counted')).rowCount, 0);
  assert.equal((await pool.query(`SELECT FROM issues i WHERE
      i.external_link_count IS DISTINCT FROM (SELECT count(*) FROM issue_remote_links r WHERE r.issue_id=i.id)
      OR i.linked_page_count IS DISTINCT FROM (SELECT count(*) FROM issue_remote_links r WHERE r.issue_id=i.id AND r.kind='page')
      OR i.linked_design_count IS DISTINCT FROM (SELECT count(*) FROM issue_remote_links r WHERE r.issue_id=i.id AND r.kind='design')`))
    .rowCount, 0);
  const [counted] = await links('MOB-1002');
  await response(await request('/issues/MOB-1002/remote-links/' + counted!.id, 'DELETE'), 204);
  assert.deepEqual((await search('externalLinkCount = 0 AND key = MOB-1002')).keys, ['MOB-1002']);
});
