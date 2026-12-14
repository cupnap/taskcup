import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { mentionToken, type Issue, type IssueCreation, type IssueOptions, type Page, type QueryIssue } from '@taskcup/shared';
import { issueFixture, rejected, response, waitForIssueCounterLock } from './issues-fixture';

type Job = {id: string; state: string; processed: number; total: number};
const issueOps = (id: string) => '/projects/' + id + '/issue-ops';

test('bulk creation validates every row, writes once, and publishes one event', async t => {
  const {request, member, viewer, main, list, db} = await issueFixture(t);
  const endpoint = issueOps(main.id) + '/bulk-create';
  const titles = ['Взвесить входящую поставку', 'Сверить накладную № 12345', 'Подготовить вечерний отчёт'];
  await rejected(await request(viewer,endpoint,'POST',{titles}),403,'FORBIDDEN');
  await rejected(await request(member,endpoint,'POST',{titles:[titles[0],' '.repeat(155)]}),400,'INVALID_INPUT');
  assert.deepEqual((await response<Page<Issue>>(await request(member,list),200)).items,[]);
  const created = await response<{items:Issue[]}>(await request(member,endpoint,'POST',{titles}),201);
  assert.deepEqual(created.items.map(({title}) => title), titles);
  assert.equal(new Set(created.items.map(({id}) => id)).size,titles.length);
  assert.equal((await db.pool.query("SELECT id FROM outbox_events WHERE type='issue-ops.bulk.created'")).rowCount,1);
  assert.equal((await db.pool.query("SELECT id FROM outbox_events WHERE type='issue.created'")).rowCount,0);
});

for (const mode of ['single', 'bulk'] as const) for (const hidden of [false, true]) {
  test(`${mode} creation returns the renamed project key while waiting on its counter (hidden=${hidden})`, async t => {
    const f = await issueFixture(t);
    await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
    if (hidden) {
      const {id} = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
        name: 'Закрытая приёмка', principals: ['role:admin'],
      }), 201);
      await f.db.pool.query('UPDATE permission_levels SET is_default=true WHERE id=$1', [id]);
    }
    const lock = await f.db.pool.connect();
    let pending: Promise<Response> | undefined;
    try {
      await lock.query('BEGIN');
      await lock.query('SELECT 1 FROM issue_counters WHERE project_id=$1 FOR UPDATE', [f.main.id]);
      pending = mode === 'bulk'
        ? f.request(f.member, issueOps(f.main.id) + '/bulk-create', 'POST', {titles: ['Принять груз', 'Сверить накладную']})
        : f.request(f.member, f.list, 'POST', {title: 'Принять груз'});
      await waitForIssueCounterLock(f.db.pool, lock);
      await response(await f.request(f.admin, '/projects/' + f.main.id, 'PATCH', {key: 'CARGO'}), 200);
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
      await pending?.catch(() => undefined);
    }
    const res = await pending;
    const items = mode === 'bulk' ? (await response<{items: IssueCreation[]}>(res, 201)).items
      : [await response<IssueCreation>(res, 201)];
    assert.deepEqual(items.map(item => item.key), mode === 'bulk' ? ['CARGO-1', 'CARGO-2'] : ['CARGO-1']);
    for (const item of items) {
      assert.equal('hiddenBySecurity' in item, hidden);
      const card = await f.request(f.member, '/issues/' + item.key);
      if (hidden) await rejected(card, 404, 'NOT_FOUND');
      else assert.deepEqual(item, await response<Issue>(card, 200));
    }
  });
}

for (const deactivateRecipient of [false, true]) {
  test(`bulk create with template mentions returns card JSON byte for byte (inactive recipient=${deactivateRecipient})`, async t => {
    const f = await issueFixture(t);
    const {types} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
    const typeId = types.find(type => type.isDefault)!.id;
    const path = issueOps(f.main.id);
    const description = 'Сверить накладную с ' + mentionToken(f.member.id) + ' и ' + mentionToken(f.viewer.id);
    await response(await f.request(f.admin, path + '/templates/' + typeId, 'PUT', {description}), 200);
    if (deactivateRecipient) await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [f.viewer.id]);
    const {items} = await response<{items: Issue[]}>(await f.request(f.member, path + '/bulk-create', 'POST', {
      titles: ['Разгрузить первую машину', 'Сверить накладную', 'Принять оборудование'],
    }), 201);
    for (const item of items) {
      assert.deepEqual(item.mentions?.map(({id}) => id), deactivateRecipient ? [f.member.id] : [f.member.id, f.viewer.id]);
      const card = await f.request(f.member, '/issues/' + item.key);
      assert.equal(card.status, 200);
      assert.equal(JSON.stringify(item), await card.text());
    }
  });
}

test('parallel single and bulk creates with parents in opposite projects allocate gapless numbers', async t => {
  const f = await issueFixture(t);
  const second = await f.project('CARGO');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'member')", [second.id, f.member.id]);
  const projects: {id: string; path: string; epicId: string; typeId: string}[] = [];
  for (const {id} of [f.main, second]) {
    const path = '/projects/' + id;
    const {types} = await response<IssueOptions>(await f.request(f.admin, path + '/issue-options'), 200);
    const epic = await response<Issue>(await f.request(f.member, path + '/issues', 'POST', {
      title: 'План работы склада', typeId: types.find(type => type.epic)!.id,
    }), 201);
    projects.push({id, path, epicId: epic.id, typeId: types.find(type => type.isDefault)!.id});
  }
  await Promise.all(projects.flatMap(({path, typeId}, index) => {
    const parentId = projects[1 - index]!.epicId;
    const create = async (label: number) => {
      if (label % 2 === 0) {
        const {items} = await response<{items: Issue[]}>(await f.request(f.member, path + '/issue-ops/bulk-create', 'POST', {
          titles: ['Разгрузка ' + label, 'Сверка ' + label, 'Приёмка ' + label], typeId, parentId,
        }), 201);
        assert.deepEqual(items.map(item => item.number), [0, 1, 2].map(offset => items[0]!.number + offset));
        assert.deepEqual(items.map(item => item.parentId), [parentId, parentId, parentId]);
      } else {
        const issue = await response<Issue>(await f.request(f.member, path + '/issues', 'POST', {
          title: 'Проверка ' + label, typeId, parentId,
        }), 201);
        assert.equal(issue.parentId, parentId);
      }
    };
    return Array.from({length: 6}, (_, label) => create(label));
  }));
  for (const {id} of projects) {
    const {rows} = await f.db.pool.query<{number: number}>(
      'SELECT number FROM issues WHERE project_id=$1 ORDER BY number', [id],
    );
    assert.deepEqual(rows.map(({number}) => number), Array.from({length: 13}, (_, index) => index + 1));
    const {rows: [counter]} = await f.db.pool.query<{last_number: number}>('SELECT last_number FROM issue_counters WHERE project_id=$1', [id]);
    assert.equal(counter?.last_number, 13);
  }
});

test('a write failure on the third bulk row rolls back the issues, counter, search rows and event', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query(`CREATE FUNCTION fail_bulk_row() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.number=3 THEN RAISE EXCEPTION 'Конфликт при приёмке' USING ERRCODE='40001'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER fail_bulk_row BEFORE INSERT ON issues FOR EACH ROW EXECUTE FUNCTION fail_bulk_row()`);
  await rejected(await f.request(f.member, issueOps(f.main.id) + '/bulk-create', 'POST', {
    titles: ['Первая накладная', 'Вторая накладная', 'Третья накладная', 'Четвёртая накладная'],
  }), 409, 'CONFLICT');
  const {rows: [state]} = await f.db.pool.query(`SELECT
    (SELECT last_number FROM issue_counters WHERE project_id=$1) AS number,
    EXISTS (SELECT FROM issues WHERE project_id=$1) AS issues,
    EXISTS (SELECT FROM query_document_issue_rows WHERE project_id=$1) AS searchable,
    EXISTS (SELECT FROM outbox_events WHERE type IN ('issue.created','issue-ops.bulk.created') AND payload->>'projectId'=$2) AS event`,
  [f.main.id, f.main.id]);
  assert.deepEqual(state, {number: 0, issues: false, searchable: false, event: false});
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Повторить приёмку'}), 201);
  assert.equal(issue.key, 'SHIP-1');
});

test('bulk archive snapshots visible TQL matches and records one completion event', async t => {
  const {request, admin, member, viewer, outsider, main, list, db} = await issueFixture(t);
  const make = async (title: string, labels: string[]) => response<Issue>(await request(member,list,'POST',{title,labels}),201);
  const first = await make('Сверить партию кейсов',['архивирование']);
  const second = await make('Принять оборудование',['архивирование']);
  const keep = await make('Обновить график проверок',[]);
  const endpoint = issueOps(main.id) + '/archive/bulk';
  await rejected(await request(viewer,endpoint,'POST',{keys:[first.key]}),403,'FORBIDDEN');
  await rejected(await request(outsider,endpoint,'POST',{keys:[first.key]}),404,'NOT_FOUND');
  await rejected(await request(admin,endpoint,'POST',{keys:['bad value']}),400,'INVALID_INPUT');
  await rejected(await request(admin,endpoint,'POST',{keys:['SHIP-999']}),404,'NOT_FOUND');
  const tql = 'labels = "архивирование"';
  const job = await response<Job>(await request(admin,endpoint,'POST',{tql}),202);
  const jobPath = issueOps(main.id) + '/archive/jobs/' + job.id;
  let progress = job;
  for (let i=0; i<100 && progress.state !== 'completed'; i++) {
    await delay(30);
    progress = await response<Job>(await request(admin,jobPath),200);
    assert.notEqual(progress.state,'failed');
  }
  assert.deepEqual([progress.state,progress.processed,progress.total], ['completed',2,2]);
  assert.deepEqual((await response<Page<Issue>>(await request(viewer,list),200)).items.map(({id}) => id),[keep.id]);
  const query = await response<Page<QueryIssue>>(await request(viewer, '/query/search?q=' + encodeURIComponent(tql)),200);
  assert.deepEqual(query.items,[]);
  assert.deepEqual((await response<Page<Issue>>(await request(viewer,issueOps(main.id) + '/archive'),200)).items.map(({id}) => id),
    [second.id,first.id]);
  assert.equal((await db.pool.query("SELECT id FROM outbox_events WHERE type='issue-ops.bulk.archived'")).rowCount,1);
});

test('after an admitted archive request loses its session, the queued batch makes no changes', async t => {
  const {request, admin, member, main, list, db} = await issueFixture(t);
  const issue = await response<Issue>(await request(member,list,'POST',{title:'Не менять после отзыва допуска'}),201);
  const pause = await db.pool.connect();
  let job: Job;
  try {
    await pause.query('BEGIN');
    await pause.query("SELECT pg_advisory_xact_lock(hashtext('issue-ops.archive-jobs'))");
    job = await response<Job>(await request(admin,issueOps(main.id) + '/archive/bulk','POST',{keys:[issue.key]}),202);
    await db.pool.query('DELETE FROM sessions WHERE user_id=$1',[admin.id]);
  } finally {
    await pause.query('ROLLBACK');
    pause.release();
  }
  let attempts = 0;
  for (let wait=0; wait<100 && !attempts; wait++) {
    await delay(30);
    const result = await db.pool.query<{attempts:number;processed:number}>(
      'SELECT attempts,processed FROM issue_ops_archive_jobs WHERE id=$1',[job.id],
    );
    assert.equal(result.rows[0]?.processed,0);
    attempts = result.rows[0]!.attempts;
  }
  assert.ok(attempts>0,'the worker evaluated the expired credential');
  assert.equal((await response<Issue>(await request(member,'/issues/' + issue.key),200)).archivedAt,undefined);
  assert.equal((await db.pool.query("SELECT FROM outbox_events WHERE type='issue-ops.bulk.archived'")).rowCount,0);
});

test('one bulk outbox event delivers a created notification for every visible work item', async t => {
  const {request,admin,viewer,main,db} = await issueFixture(t);
  await db.pool.query("UPDATE projects SET notification_rules=$2 WHERE id=$1",[main.id,{created:['user:'+viewer.id]}]);
  const {items} = await response<{items:Issue[]}>(await request(admin,issueOps(main.id) + '/bulk-create','POST',{
    titles:['Сверка счетов','Проверка документации','Подтверждение погрузки'],
  }),201);
  let delivered: string[] = [];
  for (let wait=0;wait<100 && delivered.length<items.length;wait++) {
    await delay(30);
    const {rows} = await db.pool.query<{issue_id:string}>('SELECT issue_id FROM notifications WHERE user_id=$1',[viewer.id]);
    delivered = rows.map(({issue_id}) => issue_id);
  }
  assert.deepEqual(delivered.sort(),items.map(({id}) => id).sort());
});

test('date functions select the same archive targets as TQL search in the user time zone', async t => {
  const {request,admin,main,list,db} = await issueFixture(t);
  const {rows:[day]} = await db.pool.query<{zone:string;local:string;utc:string}>(`
    SELECT zone,(now() AT TIME ZONE zone)::date::text AS local,current_date::text AS utc
    FROM unnest(ARRAY['Etc/GMT+12','Pacific/Kiritimati']) AS zone
    WHERE (now() AT TIME ZONE zone)::date<>current_date LIMIT 1
  `);
  assert.ok(day);
  await db.pool.query('UPDATE users SET time_zone=$2 WHERE id=$1',[admin.id,day.zone]);
  const local = await response<Issue>(await request(admin,list,'POST',{title:'Сдать отчёт в местный день',dueDate:day.local}),201);
  await response(await request(admin,list,'POST',{title:'Сдать отчёт по UTC',dueDate:day.utc}),201);
  const tql = 'project = SHIP AND due = startOfDay()';
  const search = await response<Page<QueryIssue>>(await request(admin,'/query/search?q='+encodeURIComponent(tql)),200);
  assert.deepEqual(search.items.map(({id}) => id),[local.id]);
  const endpoint = issueOps(main.id) + '/archive';
  const job = await response<Job>(await request(admin,endpoint+'/bulk','POST',{tql}),202);
  for (let wait=0;wait<100;wait++) {
    const progress = await response<Job>(await request(admin,endpoint+'/jobs/'+job.id),200);
    if (progress.state==='completed') break;
    assert.notEqual(progress.state,'failed');
    await delay(30);
  }
  const archived = await response<Page<Issue>>(await request(admin,endpoint),200);
  assert.deepEqual(archived.items.map(({id}) => id),[local.id]);
});
