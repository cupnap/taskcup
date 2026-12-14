import {ApiError} from '../../core';
import {JiraOAuth,PeerAuthenticationError} from './jira-oauth';
import {PeerRemote,RemoteRejected,RemoteUnavailable,type FeedCursor} from './remote';
import type {SyncOutcome,SyncWork} from './schedule';
import type {PeerSyncStore} from './sync-store';

export async function pollRemoteChanges(store:PeerSyncStore,oauth:JiraOAuth,job:SyncWork,signal:AbortSignal):Promise<SyncOutcome> {
  const source=await store.db.transaction(async ({client})=>{
    const site=await store.site(client,job.projectId,job.siteId,'share');
    const config=await store.configuration(client,site.id);
    if (!site.available || !config?.enabled) return;
    const credential=await store.credentials(client,site.id);
    const {rows:[state]}=await client.query<{sync_cursor:FeedCursor|null}>(
      'SELECT sync_cursor FROM peer_sites WHERE id=$1',[site.id],
    );
    const projects=site.provider==='taskcup'?[]:(await client.query<{key:string}>(`
      SELECT DISTINCT regexp_replace(remote_key,'-[0-9]+$','') AS key FROM peer_sync_bindings
      WHERE site_id=$1 AND sync_ready_at IS NOT NULL AND remote_key IS NOT NULL LIMIT 41`,[site.id])).rows.map(row=>row.key);
    const scoped=projects.length<=40 && projects.every(key=>/^[A-Z][A-Z0-9_]{0,80}$/u.test(key))?projects:[];
    return {site,config,credential,cursor:state?.sync_cursor??{},projects:scoped};
  }).catch((error:unknown)=>{
    if (error instanceof ApiError && error.getStatus()===404) return;
    throw error;
  });
  if (!source) return 'poll-stopped';
  const {site,config,credential,cursor,projects}=source;
  try {
    const remote=await PeerRemote.connect(store,oauth,site,config,credential,signal,async()=>{});
    const result=await remote.changedIssues(cursor,projects);
    await store.db.transaction(async tx=>{
      const {client}=tx;
      const active=await store.site(client,job.projectId,job.siteId,'update');
      const settings=await store.configuration(client,site.id);
      if (!active.available || active.version!==site.version || settings?.version!==config.version) return;
      const update=await client.query(`
        UPDATE peer_sites SET sync_cursor=$3,sync_poll_at=statement_timestamp()+CASE WHEN $4 THEN interval '0' ELSE interval '30 seconds' END
        WHERE id=$1 AND sync_lease_id=$2`,[site.id,job.leaseId,JSON.stringify(result.next),result.more]);
      if (!update.rowCount || !result.items.length) return;
      await client.query(`
        UPDATE peer_sync_bindings b SET sync_ready_at=least(b.sync_ready_at,statement_timestamp()),sync_revision=b.sync_revision+1
        FROM jsonb_to_recordset($2::jsonb) AS changes(id text,observed timestamptz)
        WHERE b.site_id=$1 AND b.remote_id=changes.id AND b.sync_ready_at IS NOT NULL
          AND (changes.observed IS NULL OR b.remote_observed_at IS NULL OR changes.observed>b.remote_observed_at)`,
      [site.id,JSON.stringify(result.items.map(change=>({id:change.id,observed:change.updatedAt===undefined?null:new Date(change.updatedAt)})))]);
    });
    return 'polled';
  } catch (error) {
    if (error instanceof PeerAuthenticationError) {
      await store.db.transaction(async tx=>{
        const active=await store.site(tx.client,job.projectId,job.siteId,'update');
        const settings=await store.configuration(tx.client,site.id);
        if (active.version===site.version && settings?.version===config.version) {
          if (error.siteWide) await store.revokeSiteAccess(tx,site);
          else await store.noticeUnavailable(tx,site);
        }
      });
      return 'poll-stopped';
    }
    if (error instanceof RemoteUnavailable) return 'poll-stopped';
    if (error instanceof RemoteRejected && (cursor.taskcup || cursor.nextPageToken || cursor.startAt)) {
      await store.db.pool.query(`
        UPDATE peer_sites s SET sync_cursor=$3,sync_poll_at=statement_timestamp()
        FROM peer_sync_configurations c
        WHERE s.id=$1 AND s.sync_lease_id=$2 AND c.site_id=s.id AND c.version=$4`,
      [site.id,job.leaseId,JSON.stringify({lastPoll:cursor.lastPoll}),config.version]);
      return 'polled';
    }
    throw error;
  }
}
