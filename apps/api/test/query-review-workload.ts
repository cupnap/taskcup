import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import type {Pool} from 'pg';
import {parseTql} from '../src/modules/query/parser';
import {reviewCookie, reviewKeys, type ReviewRole} from './query-review-dataset';

export const parts = ['registry', 'target', 'wide'] as const;
export type ReviewPart = typeof parts[number];
type Row = [name: string, query: string];
type ReviewBody = {
  count?: number;
  items?: {id: string; key: string; projectId: string; title: string; highlight: string | null}[];
  nextCursor?: string | null;
  error?: {code: string};
};
export type ReviewResponse = {status: number; body: ReviewBody};
export type ReviewExpected = string | number;

type TqlStatus = {status: number; body: {error?: {code: string}}};
export const isReviewTimeout = ({status, body}: TqlStatus) => status === 422 && body.error?.code === 'TQL_TIMEOUT';

export async function retryReviewTimeout<T>(read: () => Promise<T>, response: (attempt: T) => TqlStatus) {
  const first = await read();
  let last = first;
  for (let attempt = 0; attempt < 3 && isReviewTimeout(response(last)); attempt++) last = await read();
  return {first, last};
}

export async function reviewCases(pool: Pool) {
  const cases = JSON.parse(readFileSync(join(__dirname, 'fixtures/query-review-cases.json'), 'utf8')) as Record<ReviewPart, Row[]>;
  const {rows: fields} = await pool.query<{name: string; id: string}>('SELECT name,id FROM customfield_definitions');
  const {rows: projects} = await pool.query<{key: string; id: string}>('SELECT key,id FROM projects');
  const refs = new Map([
    ['keys', reviewKeys],
    ...fields.map(({name, id}) => ['cf:' + name, 'cf[' + id + ']'] as const),
    ...projects.map(({key, id}) => ['project:' + key, id] as const),
  ]);
  const projectKeys = new Map(projects.map(({key, id}) => [id, key]));
  const resolve = (query: string) => {
    let resolved = query.replace(/\{([^{}]+)\}/g, (_, reference: string) => {
      const value = refs.get(reference);
      assert.ok(value, 'Missing query fixture reference ' + reference);
      return value;
    });
    // Recorded queries used rank for the issue number. Keep those page
    // fingerprints and exercise the board rank separately in the plan matrix.
    for (const {field} of parseTql(resolved).order.reverse()) {
      if (field.kind === 'word' && field.text.toLowerCase() === 'rank')
        resolved = resolved.slice(0, field.offset) + 'issueNumber' + resolved.slice(field.offset + field.text.length);
    }
    return resolved;
  };
  return {cases, resolve, projectKeys};
}

export const caseLimit = (part: ReviewPart) => part === 'registry' ? 7 : 31;

export async function reviewRequest(base: string, role: ReviewRole, endpoint: 'search' | 'count',
  q: string, limit: number, cursor?: string | null): Promise<ReviewResponse> {
  const params = new URLSearchParams({q});
  if (endpoint === 'search') params.set('limit', String(limit));
  if (cursor) params.set('cursor', cursor);
  const response = await fetch(base + '/query/' + endpoint + '?' + params, {headers: {
    cookie: reviewCookie(role), origin: 'http://taskcup.test', 'x-taskcup-request': '1',
  }});
  return {status: response.status, body: await response.json() as ReviewBody};
}

export async function readReview(...args: Parameters<typeof reviewRequest>) {
  return (await retryReviewTimeout(() => reviewRequest(...args), result => result)).last;
}

// Assert the exact page length, order, issue IDs, project, display fields and
// presence of a next cursor without storing thousands of duplicate issue rows.
export function reviewExpected({status, body}: ReviewResponse, projectKeys: ReadonlyMap<string, string>): ReviewExpected {
  if (status !== 200) return -status;
  assert.equal(typeof body.count, 'number');
  if (!body.items) return body.count!;
  const items = body.items.map(({id, key, projectId, title, highlight}) => {
    const project = projectKeys.get(projectId);
    assert.ok(project, 'Unexpected project ID for ' + key);
    assert.equal(project, key.split('-')[0]);
    return [id, key, project, title, highlight];
  });
  const digest = createHash('sha256').update(JSON.stringify([Boolean(body.nextCursor), items])).digest('base64url');
  return body.count + '/' + digest;
}
