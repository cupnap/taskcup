import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { checkDocument, type Issue } from '@taskcup/shared';
import { sessionCookie, tokenHash } from '../src/core';
import { seedPerfIssues } from '../src/seed-perf';
import { createTestServer } from './harness';
import { seedPool } from './perf-datasets';
import { analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes } from './perf-stats';

const warmup = 10;
const sampleCount = 100;
const volume = 200_000;
async function p95(run: (index: number) => Promise<void>) {
  const samples: number[] = [];
  for (let index = 0; index < warmup + sampleCount; index++) {
    const start = performance.now();
    await run(index);
    if (index >= warmup) samples.push(performance.now() - start);
  }
  samples.sort((left, right) => left - right);
  return samples[Math.ceil(samples.length * 0.95) - 1]!;
}

const text = (value: string, marks?: unknown[]) => marks ? {type: 'text', text: value, marks} : {type: 'text', text: value};
const paragraph = (...content: unknown[]) => ({type: 'paragraph', content});
function richDocument(ownerId: string) {
  const sentence = 'Проверить комплектность паллет на рампе №4, сверить накладные и пломбы перед выгрузкой';
  return checkDocument({type: 'doc', version: 1, content: [
    {type: 'heading', attrs: {level: 2}, content: [text('План приёмки поставки')]},
    ...Array.from({length: 30}, (_, index) => paragraph(
      text(sentence + ' · ' + index + ' '), text('срочно', [{type: 'strong'}]), text(' и '),
      text('по регламенту', [{type: 'link', attrs: {href: 'https://wiki.example.com/приёмка'}}]), text('.'),
    )),
    {type: 'taskList', content: Array.from({length: 30}, (_, index) => ({
      type: 'taskItem', attrs: {localId: 'item' + index, state: index % 3 ? 'TODO' : 'DONE'},
      content: [text('Пункт проверки ' + index + ' '), {type: 'mention', attrs: {id: ownerId}}],
    }))},
    {type: 'table', content: Array.from({length: 20}, (_, row) => ({type: 'tableRow', content: Array.from({length: 4}, (_, cell) => ({
      type: row ? 'tableCell' : 'tableHeader', content: [paragraph(text('Ячейка ' + row + '×' + cell))],
    }))}))},
    {type: 'codeBlock', attrs: {language: 'json'}, content: [text(JSON.stringify({pallets: 18, seals: ['A-17', 'B-02']}, null, 2))]},
    {type: 'panel', attrs: {panelType: 'warning'}, content: [paragraph(text('Хрупкий груз: не штабелировать'))]},
  ]});
}
function legacyMarkdown(ownerId: string) {
  const lines = ['## План приёмки поставки', ''];
  for (let index = 0; index < 30; index++)
    lines.push('Проверить комплектность паллет на рампе №4 · ' + index + ' **срочно** и [по регламенту](https://wiki.example.com/x).', '');
  for (let index = 0; index < 30; index++) lines.push('- Пункт проверки ' + index + ' @[' + ownerId + ']');
  lines.push('', '```json', '{"pallets": 18}', '```', '', '> Хрупкий груз');
  return lines.join('\n');
}

for (const mode of perfStatsModes('both')) test('rich and legacy issue cards stay within budgets on 200,000 issues (' + mode + ' statistics)', async (t) => {
  for (let run = 1; run <= 3; run++) {
    await t.test('run ' + run, async () => {
      const {db, base, close} = await createTestServer();
      try {
        const tables = ['issues', 'issue_comments', 'issue_checklist_items'];
        await disablePerfAutoAnalyze(db.pool, tables);
        const seed = seedPool();
        const project = await (async () => {
          const first = await seedPerfIssues(seed, 'PERF', 50_000, {analyze: false});
          for (const key of ['PERFB', 'PERFC', 'PERFD']) await seedPerfIssues(seed, key, 50_000, {analyze: false});
          return first;
        })().finally(() => seed.end());
        const {rows: [total]} = await db.pool.query<{count: number}>('SELECT count(*)::int AS count FROM issues');
        assert.equal(total!.count, volume);
        const document = richDocument(project.ownerId);
        assert.ok(document.ok);
        const doc = JSON.stringify(document.document);
        await db.pool.query(
          `UPDATE issues SET description_doc=$2::jsonb, description=$3 WHERE project_id=$1 AND number % 250 = 1`,
          [project.id, doc, 'План приёмки поставки'],
        );
        await db.pool.query(`UPDATE issues SET description=$2 WHERE project_id=$1 AND number % 250 = 2`, [project.id, legacyMarkdown(project.ownerId)]);
        await analyzePerfTables(db.pool, mode, tables);
        const token = randomBytes(32).toString('hex');
        await db.pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')", [project.ownerId, tokenHash(token)]);
        const headers = {cookie: sessionCookie + '=' + token};
        const write = {...headers, origin: 'http://taskcup.test', 'x-taskcup-request': '1', 'content-type': 'application/json'};
        const card = (offset: number) => p95(async (index) => {
          const key = project.key + '-' + (offset + (index % 200) * 250);
          const res = await fetch(base + '/issues/' + key, {headers});
          assert.equal(res.status, 200);
          const issue = (await res.json()) as Issue;
          assert.ok(issue.descriptionDocument.content.length > 30);
        });
        const rich = await card(1);
        const legacy = await card(2);
        const create = await p95(async (index) => {
          const res = await fetch(base + '/projects/' + project.id + '/issues', {
            method: 'POST', headers: write, body: JSON.stringify({title: 'Приёмка поставки · ' + index, description: document.document}),
          });
          assert.equal(res.status, 201);
          await res.arrayBuffer();
        });
        t.diagnostic(`run ${run}, ${volume} issues, ${mode}: rich card p95 ${rich.toFixed(2)} ms, legacy card ${legacy.toFixed(2)} ms, rich create ${create.toFixed(2)} ms`);
        assert.ok(rich < 100, 'Rich issue card p95 must be under 100 ms');
        assert.ok(legacy < 100, 'Legacy Markdown card p95 must be under 100 ms');
        assert.ok(create < 150, 'Rich issue creation p95 must be under 150 ms');
      } finally {
        await close();
      }
    });
  }
});
