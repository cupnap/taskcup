import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import {io} from 'socket.io-client';
import type {DeliveredEvent, Issue, IssueOptions, SubscriptionReply, WorkflowState} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';
import {seedPool} from './perf-datasets';

test('20,000 migrated issues yield one event per socket and leave other projects live within one second', async (t) => {
  for (let run = 1; run <= 3; run++) await t.test('delivery ' + run, async (sample) => {
    const f = await issueFixture(sample);
    const route = '/projects/' + f.main.id + '/workflow';
    const {live, version} = await response<WorkflowState>(await f.request(f.admin, route), 200);
    const {types, priorities} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
    const typeId = types.find(({isDefault}) => isDefault)!.id;
    const [todo, working] = live.statuses;
    const count = 20_000;
    const seed = seedPool();
    sample.after(() => seed.end());
    await seed.query(
      `INSERT INTO issues(project_id,number,title,description,type_id,status_id,priority_id,author_id,deleted_at)
       SELECT $1,g,'Проверка накладной № ' || g,'',$2,$3,$4,$5,CASE WHEN g=1 THEN now() END
       FROM generate_series(1,$6) g`,
      [f.main.id, typeId, working!.id, priorities.find(({isDefault}) => isDefault)!.id, f.member.id, count],
    );
    live.statuses = live.statuses.filter(({id}) => id !== working!.id);
    const flow = live.workflows[0]!;
    flow.statusIds = live.statuses.map(({id}) => id);
    flow.transitions = flow.transitions.filter(({from, to}) => from !== working!.id && to !== working!.id);
    const saved = await response<WorkflowState>(await f.request(f.admin, route + '/draft', 'PUT', {version, scheme: live}), 200);

    const other = await f.project('WARE');
    await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'member'),($1,$3,'viewer')",
      [other.id, f.member.id, f.viewer.id]);
    const readers = [f.admin, f.viewer, ...Array.from({length: 18}, () => f.member)];
    const sockets = readers.map(({cookie}) => io(new URL(f.base).origin, {
      transports: ['websocket'], autoConnect: false, reconnection: false, timeout: 2000,
      extraHeaders: {cookie, origin: 'http://taskcup.test'},
    }));
    sample.after(() => {for (const socket of sockets) socket.disconnect();});
    await Promise.all(sockets.map(async (socket) => {
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('connect_error', reject);
        socket.connect();
      });
      for (const projectId of [f.main.id, other.id]) {
        const reply: SubscriptionReply = await socket.timeout(2000).emitWithAck('project.subscribe', {projectId});
        assert.deepEqual(reply, {ok: true});
      }
    }));
    const projectEvents = sockets.map(() => [] as DeliveredEvent[]);
    // The next event in the other project also marks the end of migration traffic on each socket.
    const deliveries = Promise.all(sockets.map((socket, index) => new Promise<{issueId: string; time: number}>((resolve) => {
      socket.on('project.event', (event: DeliveredEvent) => {
        if ('projectId' in event.payload && event.payload.projectId === f.main.id) projectEvents[index]!.push(event);
        if (event.type === 'issue.created' && event.payload.projectId === other.id)
          resolve({issueId: event.payload.issueId, time: performance.now()});
      });
    })));
    const published = await response<WorkflowState>(await f.request(f.admin, route + '/publish', 'POST', {
      version: saved.version, moves: {[working!.id]: todo!.id},
    }), 200);
    const start = performance.now();
    const deadline = new AbortController();
    const [unrelated, received] = await Promise.all([
      f.request(f.admin, '/projects/' + other.id + '/issues', 'POST', {title: 'Проверить остатки на соседнем складе'})
        .then((result) => response<Issue>(result, 201)),
      Promise.race([deliveries, delay(1000, undefined, {signal: deadline.signal})]),
    ]).finally(() => deadline.abort());
    const elapsed = received ? Math.max(...received.map(({time}) => time)) - start : Infinity;
    const {rows: outbox} = await f.db.pool.query(
      "SELECT type,count(*)::int AS count FROM outbox_events WHERE payload->>'projectId'=$1 GROUP BY type ORDER BY type",
      [f.main.id],
    );
    sample.diagnostic(`20 sockets, 20,000 issues, outbox ${JSON.stringify(outbox)}, other project ${elapsed.toFixed(1)} ms`);
    assert.ok(elapsed < 1000, 'the other project must receive its event on all sockets within 1,000 ms of publication');
    assert.ok(received?.every(({issueId}) => issueId === unrelated.id));
    assert.deepEqual(outbox, [{type: 'workflow.published', count: 1}]);
    for (const events of projectEvents) {
      assert.deepEqual(events.map(({type, payload}) => ({type, payload})), [{
        type: 'workflow.published',
        payload: {projectId: f.main.id, version: published.version},
      }]);
    }
    const {rows: [result]} = await seed.query(
      `SELECT count(*) FILTER (WHERE i.status_id=$2::uuid)::int AS moved,
              count(*) FILTER (WHERE i.deleted_at IS NOT NULL)::int AS archived,
              count(h.issue_id)::int AS history
       FROM issues i LEFT JOIN issue_history h ON h.issue_id=i.id AND h.field='statusId'
         AND h.old_value=to_jsonb($3::text) AND h.new_value=to_jsonb($2::text)
       WHERE i.project_id=$1`,
      [f.main.id, todo!.id, working!.id],
    );
    assert.deepEqual(result, {moved: count, archived: 1, history: count});
  });
});
