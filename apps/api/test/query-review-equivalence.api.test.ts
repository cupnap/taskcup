// @dataset-cache
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import type {Actor} from '@taskcup/shared';
import {AccessService} from '../src/core';
import {signPageCursor} from '../src/core/pagination';
import {createTestServer} from './harness';
import {analyzePerfTables} from './perf-stats';
import {captureStatements, explain, isSearchStatement, nodes, type Statement} from './query-plan-inspection';
import {queryReviewDataset, reviewCookie, reviewRoles, type ReviewRole} from './query-review-dataset';
import {reviewOrderedConstants} from './query-review-ordered-constants';
import {caseLimit, isReviewTimeout, parts, retryReviewTimeout, reviewCases, reviewExpected, reviewRequest,
  type ReviewExpected, type ReviewPart} from './query-review-workload';
import {tableNames} from './query-registry-perf-fixture';

const modes = ['stale', 'fresh'] as const;
type Mode = typeof modes[number];
type Baseline = {
  outcomes: ReviewExpected[][];
  samples: Record<Mode, Record<ReviewPart, Record<ReviewRole, number[]>>>;
};

const ascending = {column: 'sort0', direction: 'asc', nulls: 'last'} as const;
const descending = {column: 'sort0', direction: 'desc', nulls: 'last'} as const;
const legacyOrders = new Map<string, readonly {column: string; direction: 'asc' | 'desc'; nulls: 'first' | 'last'}[]>([
  ['created-default', [ascending]],
  ['created-nulls-last', [ascending]],
  ['created-desc-nulls-first', [{column: 'sort0', direction: 'desc', nulls: 'first'}]],
  ['created-secondary', [ascending, {...descending, column: 'sort1'}]],
  ['global-count', [descending]],
  ['rank-and-priority', [ascending, {...ascending, column: 'sort1'}]],
  ['both-text-query', [ascending]],
  ['uuid-project-or', [ascending]],
  ['uuid-project-not-equal', [ascending]],
  ['named-project-or', [ascending]],
  ['uuid-array', [descending]],
] as const);

test('all reviewed TQL cases retain the baseline API contract in both statistics modes', async t => {
  // Outcomes captured from the previous release on the same deterministic PostgreSQL fixture.
  // The issueHistory() case now exercises the supported function. Its two page
  // fingerprints come from the fixture's latest 50 readable views for each actor.
  const baseline = JSON.parse(readFileSync(join(__dirname, 'fixtures/query-review-baseline.json'), 'utf8')) as Baseline;
  const server = await createTestServer(undefined, queryReviewDataset);
  t.after(() => server.close());
  const {cases, resolve, projectKeys} = await reviewCases(server.db.pool);
  const orderedConstants = await reviewOrderedConstants(server.db.pool);
  const access = server.app.get(AccessService);
  const capture = captureStatements(t);
  const actors = new Map<ReviewRole, Actor | null>();
  for (const role of reviewRoles) actors.set(role, await access.authenticate(reviewCookie(role), false));

  for (const mode of modes) {
    await analyzePerfTables(server.db.pool, mode, tableNames);
    for (const part of parts) {
      await t.test(mode + ' ' + part, {concurrency: part === 'registry' ? 3 : 1}, async group => {
        let legacyCursors = 0;
        const retries: {role: ReviewRole; endpoint: string; q: string; first: Statement[]; last: Statement[]; status: number}[] = [];
        await Promise.all(reviewRoles.map(role => group.test(role, async () => {
          const actor = actors.get(role);
          assert.ok(actor);
          const actorId = actor.id;
          const samples = baseline.samples[mode][part][role];
          const alternate = baseline.samples[mode === 'stale' ? 'fresh' : 'stale'][part][role];
          assert.equal(samples.length, cases[part].length);
          const failures = [];
          const limit = caseLimit(part);
          for (const [index, [name, input]] of cases[part].entries()) {
            const q = resolve(input);
            const recorded = baseline.outcomes[samples[index]!]!;
            const other = baseline.outcomes[alternate[index]!]!;
            const expected = recorded[0] === -422 && other[0] !== -422 ? other : recorded;
            const pages = part === 'registry' ? expected : expected.slice(0, -1);
            async function request(endpoint: 'search' | 'count', cursor?: string | null, query = q) {
              const run = () => capture(() => reviewRequest(server.base, role, endpoint, query, limit, cursor), false, actorId);
              const {first, last} = await retryReviewTimeout(run, ({result}) => result);
              if (isReviewTimeout(first.result))
                retries.push({role, endpoint, q: query, first: first.statements, last: last.statements, status: last.result.status});
              return last.result;
            }
            let cursor: string | null | undefined;
            let firstCursor: string | null | undefined;
            const positionQuery = part === 'registry' && orderedConstants(name, q);
            if (positionQuery) {
              let positionCursor: string | null | undefined;
              let page = 1;
              do {
                const byPosition = await request('search', positionCursor, positionQuery);
                assert.equal(byPosition.status, 200, positionQuery);
                const result = await request('search', cursor);
                const expected = reviewExpected(byPosition, projectKeys);
                const actual = reviewExpected(result, projectKeys);
                if (expected !== actual) failures.push({name, page, expected, actual});
                positionCursor = byPosition.body.nextCursor;
                cursor = result.body.nextCursor;
                page++;
              } while (positionCursor && cursor);
              continue;
            }
            for (const [page, value] of pages.entries()) {
              if (page && !cursor) {
                failures.push({name, page: page + 1, missingCursor: true});
                break;
              }
              const result = await request('search', cursor);
              const actual = reviewExpected(result, projectKeys);
              const alternatePage = other[page];
              const reference = value === -422 && typeof alternatePage === 'string' ? alternatePage : value;
              if (reference === -422 ? result.status !== 200 : reference !== actual)
                failures.push({name, page: page + 1, expected: reference, actual, keys: result.body.items?.map(({key}) => key)});
              cursor = result.body.nextCursor;
              if (!page) firstCursor = cursor;
            }
            if (part !== 'registry') {
              const {status, body} = await request('count');
              const actual = status === 200 ? body.count : -status;
              const value = expected.at(-1) === -422 ? other.at(-1) : expected.at(-1);
              if (value === -422 ? status !== 200 : value !== actual)
                failures.push({name, count: true, expected: value, actual});
            }

            const order = part === 'target' && legacyOrders.get(name);
            if (order && firstCursor && typeof pages[1] === 'string') {
              const context = ['tql', q, actor.id, actor.sessionId,
                actor.id, actor.sessionId, actor.readProjectId, actor.anonymous, actor.guest];
              const payload = JSON.parse(Buffer.from(firstCursor.split('.')[0]!, 'base64url').toString('utf8')) as
                (string | null)[] | {tuple: (string | null)[]};
              const tuple = Array.isArray(payload) ? payload : payload.tuple;
              const sort = {
                keys: order, id: {column: 'id', direction: order.at(-1)!.direction},
              } as const;
              const sign = (contextParts: unknown[]) => signPageCursor<Record<string, unknown>>(
                server.db, JSON.stringify(contextParts), sort, tuple, server.db.pool);
              let result = await request('search', await sign(context));
              if (name === 'both-text-query') {
                // This signature was also issued by a build that could switch
                // dictionaries. Only the older signature pins its dictionary.
                assert.equal(result.status, 400);
                assert.equal(result.body.error?.code, 'TQL_CURSOR_RESTART');
                result = await request('search', await sign([...context, actor.language, 'russian']));
              }
              legacyCursors++;
              const actual = reviewExpected(result, projectKeys);
              if (actual !== pages[1]) failures.push({name, legacyCursor: true, expected: pages[1], actual});
            }
          }
          assert.deepEqual(failures, []);
        })));
        for (const {role, endpoint, q, first, last, status} of retries) {
          const before = await explain(server.db.pool, first, false, isSearchStatement);
          const after = await explain(server.db.pool, last, false, isSearchStatement);
          const shape = (plan: typeof before[number]['plan']) => [...nodes(plan)].map(node =>
            [node['Node Type'], node['Relation Name'], node['Index Name'], node['Sort Key']]);
          // A timeout during preparation can prevent a data statement from
          // reaching PostgreSQL. Compare every statement reached in both attempts.
          for (const {statement, plan} of before) {
            const retried = after.find(candidate => candidate.statement.sql === statement.sql);
            assert.ok(retried || status === 422, 'Timed-out statement disappeared on retry for ' + q);
            if (retried) assert.deepEqual(shape(retried.plan), shape(plan), q);
          }
          group.diagnostic(JSON.stringify({role, endpoint, q, status, firstPlans: before.length, finalPlans: after.length}));
        }
        if (part === 'target') assert.equal(legacyCursors, 27, 'reviewed baseline cursors');
      });
    }
  }
});
