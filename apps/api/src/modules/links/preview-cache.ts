import {createHash} from 'node:crypto';
import {Logger} from '@nestjs/common';
import type {ExternalLinkPreview} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {wakeWorkOnCommit, type Database} from '../../core';
import {fairQueueTables, markFairQueueReady} from '../../core/fair-queue';
import {previewTarget, type PreviewTarget} from './preview-target';

type Connection = Pick<PoolClient, 'query'>;
export const previewQueue = fairQueueTables('link_preview_owners', 'link_preview_jobs');
export const previewWork = 'links.preview';
export type Previewable = {url: string; display: string};
export type Pending = {ownerId: string; target: PreviewTarget};
type Cached = {key: string; preview: ExternalLinkPreview | null; fresh: boolean};

// Each project queues its own job for a page, so a project with a long queue never holds back another's
// refresh of the same page; whichever runs first fills the shared cache and the other is dropped unfetched.
export const previewJobId = (ownerId: string, key: string) => createHash('sha256').update(ownerId + '/' + key).digest('hex');

// Metadata is public and anonymous, so links to the same page share one cache entry across projects.
// An entry past its lifetime is hidden and fetched again only when someone views a link to it.
export async function withPreviews<T extends Previewable>(client: Connection, items: readonly T[], ownerOf: (item: T) => string) {
  const targets = items.map(item => previewTarget(item.url, item.display));
  const keys = [...new Set(targets.flatMap(target => target ? [target.key] : []))];
  const jobs = [...new Set(items.flatMap((item, index) => targets[index] ? [previewJobId(ownerOf(item), targets[index]!.key)] : []))];
  const cached = new Map<string, Cached>();
  const queued = new Set<string>();
  if (keys.length) {
    const {rows} = await client.query<Cached>(
      `SELECT k.key,p.preview,coalesce(p.expires_at>statement_timestamp(),false) AS fresh
       FROM unnest($1::text[]) k(key) LEFT JOIN link_previews p ON p.key=k.key AND p.route_tracked`, [keys]);
    for (const row of rows) cached.set(row.key, row);
    const {rows: waiting} = await client.query<{id: string}>('SELECT id FROM link_preview_jobs WHERE id=ANY($1::text[])', [jobs]);
    for (const {id} of waiting) queued.add(id);
  }
  const pending = new Map<string, Pending>();
  const linked = items.map((item, index) => {
    const target = targets[index];
    const entry = target && cached.get(target.key);
    const ownerId = ownerOf(item);
    if (target && entry && !entry.fresh && !queued.has(previewJobId(ownerId, target.key)))
      pending.set(previewJobId(ownerId, target.key), {ownerId, target});
    return {...item, preview: entry?.fresh ? entry.preview : null};
  });
  return {items: linked, pending: [...pending.values()]};
}

const byText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

// Owners and keys are taken in one order, so concurrent requests for the same pages cannot deadlock.
export async function queuePreviews(client: Connection, pending: readonly Pending[]) {
  const owners = new Map<string, PreviewTarget[]>();
  for (const {ownerId, target} of pending) owners.set(ownerId, [...owners.get(ownerId) ?? [], target]);
  for (const ownerId of [...owners.keys()].sort(byText)) {
    const targets = owners.get(ownerId)!.sort((a, b) => byText(a.key, b.key));
    await client.query('INSERT INTO link_preview_owners(owner_id) VALUES($1) ON CONFLICT DO NOTHING', [ownerId]);
    const {rowCount} = await client.query(
      `INSERT INTO link_preview_jobs(id,owner_id,key,url)
       SELECT t.id,$1,t.key,t.url FROM unnest($4::text[],$2::text[],$3::text[]) t(id,key,url)
       WHERE NOT EXISTS (SELECT FROM link_previews p WHERE p.key=t.key AND p.route_tracked AND p.expires_at>statement_timestamp())
       ON CONFLICT (id) DO NOTHING`,
      [ownerId, targets.map(({key}) => key), targets.map(({url}) => url), targets.map(({key}) => previewJobId(ownerId, key))],
    );
    if (rowCount) {
      await markFairQueueReady(client, previewQueue, ownerId);
      wakeWorkOnCommit(client, previewWork);
    }
  }
}

// Views of the same expired page within a few seconds request one refresh per process.
const requested = new Map<string, number>();
const requestedMs = 5000;

function firstRequests(pending: readonly Pending[]) {
  const now = Date.now();
  for (const [key, at] of requested) if (now - at > requestedMs) requested.delete(key);
  return pending.filter(({ownerId, target}) => {
    const id = previewJobId(ownerId, target.key);
    if (requested.has(id)) return false;
    requested.set(id, now);
    return true;
  });
}

// A read does not wait for the refresh it requests and does not fail with it.
export function refreshPreviews(db: Database, pending: readonly Pending[]) {
  const fresh = firstRequests(pending);
  if (!fresh.length) return;
  void db.transaction(({client}) => queuePreviews(client, fresh)).catch((error: unknown) => {
    for (const {ownerId, target} of fresh) requested.delete(previewJobId(ownerId, target.key));
    Logger.warn('Could not queue link preview refresh: ' + String(error), 'LinkPreviews');
  });
}
