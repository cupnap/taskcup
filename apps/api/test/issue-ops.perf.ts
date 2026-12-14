import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import type {Issue, IssueOpsArchiveJob, Page, QueryIssue} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';
import {perfIssues, perfProject} from './perf-datasets';
import {analyzePerfTables, perfStatsModes} from './perf-stats';

const volume = 200_000;
const key = 'ARCH';
const p95 = (times: number[]) => times.sort((a,b) => a-b)[Math.ceil(times.length*.95)-1]!;
async function measure<T>(times: number[], work: () => Promise<T>) {
  const start = performance.now();
  const value = await work();
  times.push(performance.now()-start);
  return value;
}

for (const mode of perfStatsModes()) for (let run=1;run<=3;run++)
  test(`lists, searches and archives 200,000 issues (${mode} run ${run})`,{timeout:240_000},async t => {
    const f = await issueFixture(t,undefined,perfIssues(key,volume));
    const project = await perfProject(f.db.pool,key);
    const {request,admin,member,db} = f;
    await db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin'),($1,$3,'member')",[project.id,admin.id,member.id]);
    const previous = await f.project('FRMR');
    await db.pool.query(`INSERT INTO issue_ops_key_aliases(project_id,number,issue_id)
      SELECT $1,number,id FROM issues WHERE project_id=$2 AND number=ANY($3::int[])`,
    [previous.id,project.id,Array.from({length:35},(_, index) => index*5297+1)]);
    await analyzePerfTables(db.pool,mode,['issues','issue_ops_key_aliases']);
    const route = '/projects/' + project.id;
    const list = route + '/issues';
    const search = '/query/search?q=' + encodeURIComponent('project = ARCH AND labels != "склад" ORDER BY updated DESC');
    const cardTimes: number[] = [], listTimes: number[] = [], searchTimes: number[] = [], aliasTimes: number[] = [];
    // Match the existing issues.perf.ts workload: sample each read route
    // separately, then measure writes while the archive worker is active.
    for (let index=0;index<35;index++) await measure(cardTimes,async () => {
      const card = await response<Issue>(await request(member,'/issues/' + key + '-' + (index*5297+1)),200);
      assert.equal(card.projectId,project.id);
    });
    for (let index=0;index<35;index++) await measure(listTimes,async () => {
      assert.equal((await response<Page<Issue>>(await request(member,list + '?limit=50'),200)).items.length,50);
    });
    for (let index=0;index<35;index++) await measure(searchTimes,async () => {
      assert.equal((await response<Page<QueryIssue>>(await request(member,search),200)).items.length,50);
    });
    for (let index=0;index<35;index++) await measure(aliasTimes,async () => {
      const number = index*5297+1;
      const filter = `issue in (FRMR-${number}) ORDER BY key`;
      const page = await response<Page<QueryIssue>>(await request(member,'/query/search?q='+encodeURIComponent(filter)),200);
      assert.deepEqual(page.items.map(({key}) => key),[`ARCH-${number}`]);
    });
    const jobs = route + '/issue-ops/archive';
    const start = performance.now();
    const job = await response<IssueOpsArchiveJob>(await request(admin,jobs + '/bulk','POST',{tql:''}),202);
    assert.equal(job.total,volume);
    const status = async () => response<IssueOpsArchiveJob>(await request(admin,jobs + '/jobs/' + job.id),200);
    const waitUntil = async (predicate: (job:IssueOpsArchiveJob) => boolean) => {
      let progress = await status();
      while (!predicate(progress) && performance.now()-start<175_000) {
        assert.notEqual(progress.state,'failed',JSON.stringify(progress));
        await delay(75);
        progress = await status();
      }
      assert.ok(predicate(progress),JSON.stringify(progress));
      return progress;
    };
    await waitUntil(progress => progress.processed>0);
    const createTimes: number[] = [], editTimes: number[] = [];
    for (let index=0;index<30;index++) {
      const title = 'Приёмка вне архивного снимка · ' + index;
      const issue = await measure(createTimes,async () =>
        response<Issue>(await request(member,list,'POST',{title}),201));
      await measure(editTimes,async () => {
        const edit = await response<Issue>(await request(member,'/issues/' + issue.key,'PATCH',{labels:['накладная']}),200);
        assert.deepEqual(edit.labels,['накладная']);
      });
      assert.equal((await status()).state,'running');
    }
    const finished = await waitUntil(progress => progress.state==='completed');
    assert.deepEqual([finished.total,finished.processed,finished.archived],[volume,volume,volume]);
    assert.equal((await response<Page<Issue>>(await request(member,list),200)).items.length,30);
    const timings = [
      ['card',p95(cardTimes.slice(5)),100],['list',p95(listTimes.slice(5)),300],['TQL',p95(searchTimes.slice(5)),300],['alias',p95(aliasTimes.slice(5)),300],
      ['create',p95(createTimes.slice(5)),300],['edit',p95(editTimes.slice(5)),300],
    ] as const;
    t.diagnostic(`archived ${volume} in ${((performance.now()-start)/1e3).toFixed(1)} s, ` +
      timings.map(([name,ms]) => `${name} p95 ${ms.toFixed(1)} ms`).join(', '));
    for (const [name,ms,budget] of timings) assert.ok(ms<budget,`${name} p95 ${ms.toFixed(1)} exceeds ${budget} ms`);
  });
