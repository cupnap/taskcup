import { lstat, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { siteBackupEncryptedMagic } from '@taskcup/shared';
import type { Pool, PoolClient } from 'pg';
import { appendEvents } from '../../src/core/outbox';
import { backupName, captureSiteBackup, cleanSiteBackupArtifacts, verifySiteBackup, withSiteBackupLock, type BackupContext } from './archive';
import { databasePool } from './archive-database';
import type { BackupFormat } from './archive-format';
import { workSiteRestore } from './restore-jobs';

type Job = {id:string;format:BackupFormat;state:'queued'|'running'};
type BackupResult = {size:number;encrypted:boolean}|'BACKUP_FAILED'|'VERIFICATION_FAILED'|'BACKUP_INTERRUPTED';

async function claim(db:Pool) {
  const client=await db.connect();
  try {
    await client.query('BEGIN');
    // Coordinate with an API request enqueuing a manual backup or setting the schedule.
    await client.query('SELECT singleton FROM site_export_schedule WHERE singleton FOR UPDATE');
    const {rows:[due]}=await client.query<{format:BackupFormat;owner_id:string|null}>(`UPDATE site_export_schedule
      SET next_run_at=clock_timestamp()+interval_hours*interval '1 hour'
      WHERE singleton AND enabled AND next_run_at<=statement_timestamp()
        AND NOT EXISTS(SELECT 1 FROM site_export_backups WHERE source='scheduled' AND state IN ('queued','running'))
      RETURNING format,owner_id`);
    if(due) {
      const {rows:[job]}=await client.query<Job>(
        "INSERT INTO site_export_backups(format,source,owner_id) VALUES($1,'scheduled',$2) RETURNING id,format,state",[due.format,due.owner_id],
      );
      await appendEvents(client,[{type:'site-export.backup.changed',payload:job!}]);
    }
    const {rows:[job]}=await client.query<Job>(`SELECT id,format,state FROM site_export_backups
      WHERE state IN ('queued','running') ORDER BY created_at,id LIMIT 1`);
    if(job?.state==='queued') {
      await client.query("UPDATE site_export_backups SET state='running',started_at=clock_timestamp() WHERE id=$1",[job.id]);
      await appendEvents(client,[{type:'site-export.backup.changed',payload:{...job,state:'running'}}]);
    }
    await client.query('COMMIT');
    return job;
  } catch(error) {
    await client.query('ROLLBACK').catch(()=>undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function finish(client:PoolClient,job:Job,result:BackupResult) {
  await client.query('BEGIN');
  try {
    const ready=typeof result!=='string';
    const state=ready?'ready':'failed';
    const {rowCount}=await client.query(`UPDATE site_export_backups SET state=$2,finished_at=clock_timestamp(),
      verified_at=CASE WHEN $2='ready' THEN clock_timestamp() END,size_bytes=$3,error_code=$4,encrypted=$5
      WHERE id=$1 AND state='running'`,[job.id,state,ready?result.size:null,ready?null:result,ready&&result.encrypted]);
    if (rowCount) await appendEvents(client,[{type:'site-export.backup.changed',payload:{id:job.id,format:job.format,state}}]);
    await client.query('COMMIT');
  } catch(error) {
    await client.query('ROLLBACK').catch(()=>undefined);
    throw error;
  }
}

async function prune(db:Pool,directory:string) {
  const client=await db.connect();
  try {
    await client.query('BEGIN');
    // Serialize the retention decision with an operator reserving a backup for restore.
    await client.query('SELECT singleton FROM site_export_maintenance WHERE singleton FOR UPDATE');
    const {rows}=await client.query<Pick<Job,'id'|'format'>>(`SELECT b.id,b.format FROM site_export_backups b
      WHERE state IN ('ready','failed')
      AND finished_at < statement_timestamp()-(SELECT retention_days FROM site_export_schedule WHERE singleton)*interval '1 day'
      AND NOT EXISTS(SELECT 1 FROM site_export_restore_jobs r WHERE r.backup_id=b.id AND r.state IN ('queued','running'))
      ORDER BY finished_at,id LIMIT 100`);
    for (const job of rows) await rm(join(directory,backupName(job.id,job.format)),{force:true});
    if (rows.length) await client.query('DELETE FROM site_export_backups WHERE id=ANY($1::uuid[])',[rows.map(job=>job.id)]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(()=>undefined);
    throw error;
  } finally { client.release(); }
  await db.query(`WITH expired AS (
    SELECT id FROM site_export_restore_jobs WHERE finished_at<statement_timestamp()-
      (SELECT retention_days FROM site_export_schedule WHERE singleton)*interval '1 day'
    ORDER BY finished_at,id LIMIT 100
  ) DELETE FROM site_export_restore_jobs j USING expired x WHERE j.id=x.id`);
}

async function pendingArtifact(destination:string){
  return lstat(destination).catch((error:NodeJS.ErrnoException)=>{
    if(error.code!=='ENOENT') throw error;
  });
}

async function encryptedArchive(path:string) {
  const file=await open(path,'r');
  try {
    const magic=Buffer.from(siteBackupEncryptedMagic);
    const marker=Buffer.alloc(magic.length);
    await file.read(marker,0,marker.length,0);
    return marker.equals(magic);
  } finally { await file.close(); }
}

export async function workSiteBackups(context:BackupContext,directory:string,signal?:AbortSignal) {
  return await withSiteBackupLock(context,async lifetime=>{
    await cleanSiteBackupArtifacts(context,directory);
    const db=databasePool(context.live);
    try {
      if (await workSiteRestore(db,context,directory,lifetime)) return true;
      const job=await claim(db);
      if(!job) {
        await prune(db,directory);
        return false;
      }
      const destination=join(directory,backupName(job.id,job.format));
      const prior=await pendingArtifact(destination);
      let result:BackupResult;
      try {
        if(prior) {
          if(!prior.isFile() || await verifySiteBackup(context,destination,lifetime)!==job.format)
            throw Error('Incomplete Taskcup backup');
          result={size:prior.size,encrypted:await encryptedArchive(destination)};
        } else if (job.state==='running') {
          result='BACKUP_INTERRUPTED';
        } else {
          const size=await captureSiteBackup(context,job.format,destination,lifetime);
          result={size,encrypted:true};
        }
      } catch {
        if (lifetime.aborted) {
          // A graceful shutdown can publish the failure while it still holds
          // the cluster lock. Leave a linked archive for the next worker to verify.
          if (!signal?.aborted || await pendingArtifact(destination)) lifetime.throwIfAborted();
          result='BACKUP_INTERRUPTED';
        } else {
          await rm(destination,{force:true});
          result=prior?'VERIFICATION_FAILED':'BACKUP_FAILED';
        }
      }
      if (result!=='BACKUP_INTERRUPTED') lifetime.throwIfAborted();
      const client=await db.connect();
      try { await finish(client,job,result); }
      finally { client.release(); }
      await prune(db,directory);
      return true;
    } finally {
      await db.end();
    }
  },signal) ?? false;
}
