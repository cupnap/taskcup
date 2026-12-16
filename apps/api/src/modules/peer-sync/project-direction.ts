import type {Database,Transaction} from '../../core';

// Existing manually paired sites have no project pass.
export const pairWritesAllowed=(site:string)=>`NOT EXISTS(SELECT FROM peer_project_passes pass
  WHERE pass.site_id=${site} AND (pass.direction<>'both' OR pass.state<>'running'))`;

export async function assertPairDirection(client:Transaction['client'],siteId:string) {
  const {rows:[pass]}=await client.query<{allowed:boolean}>(`SELECT direction='both' AND state='running' AS allowed
    FROM peer_project_passes WHERE site_id=$1 FOR SHARE`,[siteId]);
  return !pass || pass.allowed;
}

export const projectLocalHash=`md5(jsonb_build_array(i.title,i.description,i.description_doc,i.status_id,i.type_id,i.priority_id,
  i.due_date,i.assignee_id,i.parent_id,i.labels,i.author_id,i.deleted_at,i.archived_at,i.security_level_id)::text)`;

const projectRemainderHash=`md5(jsonb_build_array(i.type_id,i.assignee_id,i.parent_id,i.author_id,i.deleted_at,
  i.archived_at,i.security_level_id)::text)`;
export {projectRemainderHash};

// The text of a deleted, archived or restricted issue stays in Taskcup.
export const withheld='(i.deleted_at IS NOT NULL OR i.archived_at IS NOT NULL OR i.security_level_id IS NOT NULL)';
// The time such an issue waits until: no turn comes before it is open again.
export const untilOpen="'9999-12-31Z'::timestamptz";

// A change of access is not an edit of the issue, so an edit made while the issue was closed gets its turn here.
export async function wakeOpenedIssues(db:Database,projectId:string) {
  await db.pool.query(`WITH opened AS (UPDATE peer_sync_bindings b SET sync_ready_at=statement_timestamp(),sync_revision=b.sync_revision+1,sync_failures=0
      FROM peer_sites s,issues i WHERE s.project_id=$1 AND b.site_id=s.id AND b.sync_ready_at=${untilOpen} AND i.id=b.issue_id AND NOT ${withheld}
      RETURNING b.site_id)
    UPDATE peer_project_passes p SET ready_at=statement_timestamp() FROM (SELECT DISTINCT site_id FROM opened) o
    WHERE p.site_id=o.site_id AND p.state='running' AND p.ready_at>statement_timestamp() AND p.failures=0`,[projectId]);
}

export async function observeInboundEdit(db:Database,issueId:string) {
  await db.pool.query(`WITH changed AS (UPDATE peer_sync_bindings b SET state='field-conflict'
    FROM issues i,peer_project_issue_versions v,peer_project_passes p
    WHERE b.issue_id=$1 AND i.id=b.issue_id AND v.binding_id=b.id AND p.site_id=b.site_id
      AND p.direction='inbound' AND p.state='running' AND b.state='synced' AND v.local_hash<>${projectLocalHash}
    RETURNING b.site_id,b.remote_id)
    INSERT INTO peer_project_reports(site_id,remote_id,reason) SELECT site_id,remote_id,'conflict' FROM changed ON CONFLICT DO NOTHING`,[issueId]);
}

// Source writeback runs inside the project pass. Pair synchronization needs an enabled pair configuration, so a
// two-way pass without one writes through its source and takes its turn as soon as a local edit arrives, unless
// the source failed and the pass waits for the delay it asked for.
export async function wakeSourceWriteback(db:Database,issueId:string) {
  // A new Taskcup edit gets its own backoff instead of the failures of the one before it.
  await db.pool.query(`UPDATE peer_sync_bindings b SET sync_failures=0 FROM peer_project_passes p
    WHERE b.issue_id=$1 AND b.sync_failures>0 AND p.site_id=b.site_id AND p.direction='both'
      AND NOT EXISTS(SELECT FROM peer_sync_configurations c WHERE c.site_id=p.site_id AND c.enabled)`,[issueId]);
  await db.pool.query(`UPDATE peer_project_passes p SET ready_at=statement_timestamp() FROM peer_sync_bindings b
    WHERE b.issue_id=$1 AND p.site_id=b.site_id AND p.direction='both' AND p.state='running' AND p.ready_at>statement_timestamp() AND p.failures=0
      AND NOT EXISTS(SELECT FROM peer_sync_configurations c WHERE c.site_id=p.site_id AND c.enabled)`,[issueId]);
}

// A session lock spans the HTTP request and the transaction that acknowledges its result.
export async function withProjectPairFence<T>(db:Database,siteId:string,run:()=>Promise<T>,stopped:T):Promise<T> {
  const projectPass=await db.pool.query('SELECT FROM peer_project_passes WHERE site_id=$1',[siteId]);
  if (!projectPass.rowCount) return run();
  const client=await db.pool.connect();
  let locked=false, broken=false;
  try {
    const {rows:[result]}=await client.query<{locked:boolean}>(
      "SELECT pg_try_advisory_lock_shared(hashtextextended($1,4427)) AS locked",[siteId]);
    locked=result!.locked;
    return locked ? await run() : stopped;
  } finally {
    try {
      if (locked) await client.query("SELECT pg_advisory_unlock_shared(hashtextextended($1,4427))",[siteId]);
    } catch {broken=true;}
    client.release(broken);
  }
}

export async function lockProjectDirection(tx:Transaction,siteId:string) {
  const {rows:[result]}=await tx.client.query<{locked:boolean}>(
    "SELECT pg_try_advisory_xact_lock(hashtextextended($1,4427)) AS locked",[siteId]);
  return result!.locked;
}

export async function refreshProjectBaseline(tx:Transaction,bindingId:string,issueId:string) {
  await tx.client.query(`WITH acknowledged AS (
    UPDATE peer_project_issue_versions v SET local_hash=${projectLocalHash}
    FROM issues i WHERE i.id=$2 AND v.binding_id=$1 AND v.local_hash IS DISTINCT FROM ${projectLocalHash}
      AND v.local_remainder_hash=${projectRemainderHash} RETURNING binding_id)
    DELETE FROM peer_project_reports r USING acknowledged a,peer_sync_bindings b
      WHERE b.id=a.binding_id AND r.site_id=b.site_id AND r.remote_id=b.remote_id AND r.reason='conflict'`,[bindingId,issueId]);
}
