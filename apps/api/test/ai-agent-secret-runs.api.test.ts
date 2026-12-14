import assert from 'node:assert/strict';
import {setTimeout as pause} from 'node:timers/promises';
import test, {type TestContext} from 'node:test';
import type {AgentSession} from '@taskcup/shared';
import {EventBus} from '../src/core';
import {AiJobs} from '../src/modules/ai/jobs';
import {AiProvider} from '../src/modules/ai/provider';
import {AiWorker} from '../src/modules/ai/worker';
import {agentSetup, depotKey, interceptChecks, vault} from './ai-agent-secret-fixture';
import {response} from './issues-fixture';

const answer = 'Для приёмки важны его сроки. Кто ещё не прибыл?';
const secrets = [{name: 'depot', value: depotKey}];
type Fixture = Awaited<ReturnType<typeof agentSetup>>;
const succeeded = [['succeeded', null]];

async function until(check: () => Promise<boolean> | boolean, what: string, seconds = 10) {
  for (let attempt = 0; attempt < seconds * 20; attempt++) {
    if (await check()) return;
    await pause(50);
  }
  assert.fail('timed out waiting for: ' + what);
}

// Keeps checks that match from reaching the worker thread until release() is called.
function holdChecks(t: TestContext, matches: (texts: string[], owner: string) => boolean) {
  let held: (() => void)[] | null = [];
  let seen = 0;
  interceptChecks(t, (_worker, send, {items, owner}) => {
    if (!held || !matches(items.map(item => item.text), owner)) return send();
    seen++;
    held.push(send);
  });
  return {seen: () => seen, release: () => { for (const send of held ?? []) send(); held = null; }};
}

async function secondProject(f: Fixture) {
  const other = await f.project('DEPOT', f.admin);
  await f.memberOf(other.id, f.viewer.id);
  await f.memberOf(f.main.id, f.outsider.id);
  return other;
}

const expire = (f: Fixture) => f.db.pool.query("UPDATE ai_jobs SET available_at=statement_timestamp() WHERE status='queued' AND available_at<>'infinity'");
const siteUsage = async (f: Fixture) => (await f.db.pool.query('SELECT credits FROM ai_monthly_site_usage')).rows;

// Two runs whose checks wait took both AI places of the instance.
test('Waiting secret checks of one project take no AI place: a run of another project completes meanwhile', async t => {
  const f = await agentSetup(t, 'builtIn');
  const other = await secondProject(f);
  const a = await f.agent(f.main.id, f.member, secrets);
  const b = await f.agent(other.id, f.viewer);
  const checks = holdChecks(t, () => true);
  for (const person of [f.member, f.admin, f.outsider]) await f.mention(person, a, 'Сверь поставку.');
  await until(() => checks.seen() > 0, 'a held check');
  await until(async () => (await f.jobs()).filter(job => job.status === 'sending').length === 2, 'two waiting runs');
  await f.mention(f.viewer, b, 'Сверь поставку.');
  assert.deepEqual(await f.settled(f.viewer, 6), succeeded, 'the neighbour waited for checks of another project');
  assert.equal((await f.calls()).length, 1);
  checks.release();
  for (const person of [f.member, f.admin, f.outsider]) assert.deepEqual(await f.settled(person), succeeded);
  assert.equal((await f.calls()).length, 4);
  assert.deepEqual((await f.jobs()).map(job => job.attempts), [1, 1, 1, 1], 'waiting used up attempts');
});

test('A long history read in loops neither holds up nor repeats agent runs of its own and of another project', async t => {
  const f = await agentSetup(t, 'builtIn');
  const other = await secondProject(f);
  const a = await f.agent(f.main.id, f.member, secrets);
  const b = await f.agent(other.id, f.viewer, secrets);
  const external = await f.agent(f.main.id, f.outsider,
    Array.from({length: 20}, (_, index) => ({name: 's' + index, value: 'sk-live-' + index + '-' + 'Zq8'.repeat(8)})), 'external');
  const session = await response<AgentSession>(await f.start(f.outsider, external, 'Начни'), 201);
  const line = '2026-12-02 ERROR api/v1/orders?id=77&q=%D1%81%D0%BA%D0%BB {\\"code\\":\\"E_TIMEOUT\\"} trace=4bf92f3577b34da6a3ce929d0e0e4736 <b>&amp;</b>\n';
  await vault.put(f.db.pool, {namespace: 'ai-agents.session', reference: session.id}, JSON.stringify({messages: Array.from({length: 31},
    (_, index) => ({role: index % 2 ? 'agent' : 'user', text: line.repeat(90).slice(0, 11_900).trim(), createdAt: new Date().toISOString()}))}));
  let stop = false;
  t.after(() => { stop = true; });
  let reads = 0;
  const loops = Array.from({length: 12}, async () => {
    while (!stop) {
      const read = await f.request(f.outsider, '/ai/agent-sessions/' + session.id);
      await read.text();
      assert.ok(read.status === 200 || read.status === 429, String(read.status));
      reads++;
    }
  });
  await until(() => reads > 0, 'a finished read', 20);
  await f.mention(f.member, a, 'Сверь поставку.');
  await f.mention(f.admin, a, 'Сверь накладную.');
  await f.mention(f.viewer, b, 'Сверь поставку.');
  const states = [await f.settled(f.viewer, 60), await f.settled(f.member, 60), await f.settled(f.admin, 60)];
  stop = true;
  await Promise.all(loops);
  assert.deepEqual(states, [succeeded, succeeded, succeeded]);
  assert.equal((await f.calls()).length, 3);
  assert.deepEqual((await f.jobs()).map(job => job.attempts), [1, 1, 1]);
});

test('One project keeps two checked runs in flight; the others wait in the queue without using up attempts', async t => {
  const f = await agentSetup(t, 'builtIn');
  await f.memberOf(f.main.id, f.outsider.id);
  const a = await f.agent(f.main.id, f.member, secrets);
  const checks = holdChecks(t, () => true);
  const people = [f.member, f.admin, f.outsider];
  for (const person of people) await f.mention(person, a, 'Сверь поставку.');
  await until(async () => {
    const jobs = await f.jobs();
    return jobs.filter(job => job.status === 'sending').length === 2 && jobs.some(job => job.status === 'queued' && job.attempts === 0 && !job.error);
  }, 'two runs in flight');
  // Several claims of the postponed run leave its attempts untouched.
  for (let round = 0; round < 6; round++) {
    await expire(f);
    await pause(400);
  }
  assert.deepEqual((await f.jobs()).filter(job => job.status === 'sending').length, 2);
  checks.release();
  for (const person of people) assert.deepEqual(await f.settled(person), succeeded);
  assert.deepEqual((await f.jobs()).map(job => job.attempts), [1, 1, 1]);
  assert.equal((await f.calls()).length, 3);
});

test('A run that waits longer than its lease keeps the job: it is claimed once and the provider is called once', async t => {
  const f = await agentSetup(t, 'builtIn');
  const a = await f.agent(f.main.id, f.member, secrets);
  Object.assign(f.app.get(AiWorker), {renewalMs: 200});
  const checks = holdChecks(t, () => true);
  await f.mention(f.member, a, 'Сверь поставку.');
  await until(() => checks.seen() > 0, 'a held check');
  await f.db.pool.query("UPDATE ai_jobs SET available_at=statement_timestamp()+interval '1 second'");
  await pause(2500);
  assert.deepEqual((await f.jobs()).map(job => [job.status, job.attempts]), [['sending', 1]]);
  checks.release();
  assert.deepEqual(await f.settled(f.member), succeeded);
  assert.deepEqual((await f.jobs()).map(job => job.attempts), [1]);
  assert.equal((await f.calls()).length, 1);
});

for (const [event, change, error] of [
  ['AI is switched off', (f: Fixture) => f.request(f.admin, '/admin/ai', 'PUT', {
    version: 2, enabled: false, features: ['agent'], monthlyUserCredits: 400, monthlySiteCredits: 800,
    provider: 'openai', endpoint: 'http://ai-fixture:8058/off/v1', model: 'taskcup-demo', embeddingModel: null}), 'AI_DISABLED'],
  ['the requester loses the project', (f: Fixture) => f.db.pool.query('DELETE FROM project_members WHERE user_id=$1', [f.outsider.id]), 'AI_CONTEXT_CHANGED'],
  ['the job passes to another worker', (f: Fixture) => f.db.pool.query('UPDATE ai_jobs SET lease=gen_random_uuid()'), null],
] as const) for (const payload of [false, true]) test('No provider request follows when ' + event + ' during a check of the ' + (payload ? 'request' : 'context'), async t => {
  const f = await agentSetup(t, 'builtIn');
  await f.memberOf(f.main.id, f.outsider.id);
  const a = await f.agent(f.main.id, f.member, secrets);
  const checks = holdChecks(t, texts => texts.some(text => text.includes('taskcup-demo')) === payload);
  await f.mention(f.outsider, a, 'Сверь поставку.');
  await until(() => checks.seen() > 0, 'a held check');
  await change(f);
  checks.release();
  if (error) {
    await until(async () => (await f.jobs())[0]!.status === 'failed', 'the end of the run');
    assert.equal((await f.jobs())[0]!.error, error);
  } else await pause(1500);
  assert.equal((await f.calls()).length, 0);
});

test('A provider request takes one check, its context and its answer one more each', async t => {
  const f = await agentSetup(t, 'builtIn');
  const a = await f.agent(f.main.id, f.member, secrets);
  const sent: string[][] = [];
  interceptChecks(t, (_worker, send, {items}) => { sent.push(items.map(item => item.text)); send(); });
  await f.mention(f.member, a, 'Сверь поставку.');
  assert.deepEqual(await f.settled(f.member), succeeded);
  assert.equal(sent.filter(texts => texts.includes('taskcup-demo')).length, 1);
  assert.equal(sent.length, 3, 'context, request and answer');
});

// The paid request was repeated up to four times when the check of its answer failed.
for (const [label, failures, state, attempts] of [
  ['once', 1, ['succeeded', null], 2], ['every time', 99, ['failed', 'AI_INTERNAL_ERROR'], 4],
] as const) test('A check of the answer that fails ' + label + ' repeats only the check: the request is sent and counted once', async t => {
  const f = await agentSetup(t, 'builtIn');
  const a = await f.agent(f.main.id, f.member, secrets);
  let killed = 0;
  interceptChecks(t, (worker, send, {items}) => {
    if (items.some(item => item.text === answer) && killed < failures) {
      killed++;
      void worker.terminate();
    } else send();
  });
  await f.mention(f.member, a, 'Сверь поставку.');
  await until(async () => {
    await expire(f);
    return ['succeeded', 'failed'].includes((await f.jobs())[0]!.status);
  }, 'the end of the run', 30);
  assert.deepEqual(await f.settled(f.member), [state]);
  assert.equal(killed, Math.min(failures, 4));
  assert.equal((await f.calls()).length, 1);
  assert.deepEqual(await f.usage(f.member), [[1, 40, 9]]);
  assert.deepEqual(await siteUsage(f), [{credits: 1}]);
  assert.equal((await f.jobs())[0]!.attempts, attempts);
  const {rows: kept} = await f.db.pool.query("SELECT reference FROM integration_secrets WHERE namespace='ai.job'");
  assert.equal(kept.length, state[0] === 'succeeded' ? 1 : 0);
});

const restart = (f: Fixture) => {
  const worker = new AiWorker(f.app.get(AiJobs), f.app.get(AiProvider), f.app.get(EventBus));
  worker.onApplicationBootstrap();
  return worker;
};

test('A restart during the check of an answer resumes the run from the saved answer', async t => {
  const f = await agentSetup(t, 'builtIn');
  const a = await f.agent(f.main.id, f.member, secrets);
  const checks = holdChecks(t, texts => texts.includes(answer));
  await f.mention(f.member, a, 'Сверь поставку.');
  await until(() => checks.seen() > 0, 'the check of the answer');
  await f.app.get(AiWorker).onModuleDestroy();
  assert.deepEqual((await f.jobs()).map(job => [job.status, job.attempts]), [['queued', 0]]);
  assert.deepEqual(await f.usage(f.member), [[1, 40, 9]]);
  checks.release();
  const worker = restart(f);
  t.after(() => worker.onModuleDestroy());
  assert.deepEqual(await f.settled(f.member), succeeded);
  assert.equal((await f.calls()).length, 1);
  assert.deepEqual(await f.usage(f.member), [[1, 40, 9]]);
  assert.deepEqual(await siteUsage(f), [{credits: 1}]);
});

test('A run that ends while its answer waits for the check keeps the count of the sent request', async t => {
  const f = await agentSetup(t, 'builtIn');
  const a = await f.agent(f.main.id, f.member, secrets);
  const checks = holdChecks(t, texts => texts.includes(answer));
  await f.mention(f.member, a, 'Сверь поставку.');
  await until(() => checks.seen() > 0, 'the check of the answer');
  await f.db.pool.query('UPDATE ai_jobs SET expires_at=statement_timestamp()');
  assert.equal(await f.app.get(AiJobs).purge(), 1);
  checks.release();
  assert.deepEqual(await f.settled(f.member), [['failed', 'AI_INTERNAL_ERROR']]);
  assert.deepEqual(await f.usage(f.member), [[1, 40, 9]]);
  assert.deepEqual(await siteUsage(f), [{credits: 1}]);
  assert.equal((await f.calls()).length, 1);
  assert.equal((await f.db.pool.query("SELECT FROM integration_secrets WHERE namespace='ai.job'")).rowCount, 0);
});

test('An answer that contains a secret is refused after one counted request and nothing of it is kept', async t => {
  const f = await agentSetup(t, 'builtIn');
  const a = await f.agent(f.main.id, f.member, [{name: 'phrase', value: 'важны его сроки'}]);
  await f.mention(f.member, a, 'Сверь поставку.');
  assert.deepEqual(await f.settled(f.member), [['failed', 'AI_INVALID_RESULT']]);
  assert.equal((await f.calls()).length, 1);
  assert.deepEqual(await f.usage(f.member), [[1, 40, 9]]);
  assert.deepEqual(await siteUsage(f), [{credits: 1}]);
  assert.equal((await f.db.pool.query("SELECT FROM integration_secrets WHERE namespace='ai.job'")).rowCount, 0);
});
