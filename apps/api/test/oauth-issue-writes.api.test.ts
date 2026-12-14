import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {lockIssueConfiguration} from '../src/core/issue-configuration';
import {delegated} from './fixtures/oauth';
import {until} from './fixtures/webhooks';
import {issueFixture,rejected,response} from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
type Mutation = {path:string; method:string; body?:unknown; status:number};
type Subject = {issue:Issue; mutation:Mutation};

const createIssue = async (f:Fixture, title:string) => response<Issue>(await f.request(f.admin, f.list, 'POST', {title}), 201);

function attachment() {
  const form = new FormData();
  form.append('file', new Blob(['Груз доставлен, сверить количество мест.'], {type:'text/plain'}), 'Акт приёмки.txt');
  return form;
}

const mutations = {
  create: (f:Fixture):Mutation => ({path:f.list, method:'POST', body:{title:'Сверка накладных — повторная поставка'}, status:201}),
  update: (path:string):Mutation => ({path, method:'PATCH', body:{title:'Проверить накладные и пломбы'}, status:200}),
  transition: async (f:Fixture, path:string):Promise<Mutation> => {
    const [next] = await response<{id:string}[]>(await f.request(f.admin, path+'/transitions'), 200);
    assert.ok(next, 'the seeded workflow allows an outgoing transition');
    return {path, method:'PATCH', body:{statusId:next.id}, status:200};
  },
  comment: (path:string):Mutation => ({path:path+'/comments', method:'POST', body:{body:'В накладной не указан склад'}, status:201}),
  worklog: (path:string):Mutation => ({path:path+'/worklogs', method:'POST', body:{seconds:3600,
    startedAt:'2026-10-12T09:00:00.000Z', comment:'Сверка актов приёмки'}, status:201}),
  attachment: (path:string):Mutation => ({path:path+'/attachments', method:'POST', body:attachment(), status:201}),
  link: (path:string, other:Issue):Mutation => ({path:path+'/links', method:'POST', body:{type:'blocks',targetKey:other.key}, status:201}),
  delete: (path:string):Mutation => ({path, method:'DELETE', status:204}),
};

const lockRow = (client:PoolClient, issue:Issue) => client.query('SELECT id FROM issues WHERE id=$1 FOR UPDATE', [issue.id]);
const lockCounter = (client:PoolClient, issue:Issue) => client.query('SELECT FROM issue_counters WHERE project_id=$1 FOR UPDATE', [issue.projectId]);
const cases = {
  'create (configuration)': [mutations.create, (client:PoolClient) => lockIssueConfiguration(client,'write')],
  'create (counter)': [mutations.create, lockCounter],
  update: [(_f:Fixture,path:string) => mutations.update(path), lockRow],
  transition: [mutations.transition, lockRow],
  comment: [(_f:Fixture,path:string) => mutations.comment(path), lockRow],
  worklog: [(_f:Fixture,path:string) => mutations.worklog(path), lockRow],
  attachment: [(_f:Fixture,path:string) => mutations.attachment(path), lockRow],
  link: [(_f:Fixture,path:string,other:Issue) => mutations.link(path,other), lockRow],
  delete: [(_f:Fixture,path:string) => mutations.delete(path), lockRow],
} as const;

async function snapshot(f:Fixture) {
  const {rows:[state]} = await f.db.pool.query(`SELECT
    (SELECT jsonb_agg(i ORDER BY i.id) FROM issues i) AS issues,
    (SELECT jsonb_agg(c ORDER BY c.project_id) FROM issue_counters c) AS counters,
    (SELECT jsonb_agg(c ORDER BY c.id) FROM issue_comments c) AS comments,
    (SELECT jsonb_agg(w ORDER BY w.id) FROM worklog_entries w) AS worklogs,
    (SELECT jsonb_agg(a.id ORDER BY a.id) FROM issue_attachments a) AS attachments,
    (SELECT jsonb_agg(l ORDER BY l.id) FROM issue_links l) AS links,
    (SELECT jsonb_agg(h ORDER BY h.id) FROM issue_history h) AS history,
    (SELECT count(*) FROM audit_entries WHERE oauth_client_id IS NOT NULL AND action LIKE 'issue.%') AS issue_audit`);
  return state;
}

for (const withdrawal of ['user withdraws consent','administrator disables client'] as const) {
  test('OAuth issue writes stop when '+withdrawal+' during a lock wait', async t => {
    const f = await issueFixture(t);
    await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.outsider.id]);
    const other = await createIssue(f,'Подготовить реестр документов');
    for (const [name,[prepare,hold]] of Object.entries(cases)) await t.test(name, async () => {
      const token = await delegated(f,f.admin,['read','write']);
      const subject = async (title:string):Promise<Subject> => {
        const issue = await createIssue(f,title);
        return {issue,mutation:await prepare(f,'/issues/'+issue.key,other)};
      };
      const write = ({mutation}:Subject) => token.request(mutation.path,mutation.method,mutation.body);
      const allowed = await subject('Склад — запись с действующим согласием');
      await response(await write(allowed),allowed.mutation.status);
      const target = await subject('Склад — проверка ожидающей записи');
      const before = await snapshot(f);
      const lock = await f.db.pool.connect();
      let pending:Promise<Response>;
      try {
        await lock.query('BEGIN');
        await hold(lock,target.issue);
        const {rows:[backend]} = await lock.query<{pid:number}>('SELECT pg_backend_pid() AS pid');
        pending = write(target);
        await until(async () => (await f.db.pool.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
          AND wait_event_type='Lock' AND $1=ANY(pg_blocking_pids(pid))`, [backend!.pid])).rowCount || undefined,
        name+' waits for its write lock');
        if (withdrawal === 'user withdraws consent') {
          await response(await f.request(f.admin,'/profile/oauth/grants/'+token.grant_id,'DELETE'),204);
        } else {
          await response(await f.request(f.outsider,'/admin/oauth/clients/'+token.client_id+'/revoke-access','POST',
            {expectedEnabled:true}),200);
        }
        await rejected(await token.request('/projects/'+f.main.id),401,'UNAUTHENTICATED');
      } finally {
        await lock.query('ROLLBACK');
        lock.release();
      }
      const result = await pending;
      const after = await snapshot(f);
      await rejected(result,401,'UNAUTHENTICATED');
      assert.deepEqual(after,before);
    });
  });
}
