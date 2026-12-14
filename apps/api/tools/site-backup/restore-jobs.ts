import { lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { SiteBackup, SiteRestore } from '@taskcup/shared';
import type { Pool } from 'pg';
import { AccessService, ApiError } from '../../src/core';
import { currentQueuedActor } from '../../src/core/queued-actor';
import { accountSessionProof } from '../../src/modules/sessions';
import { assembleRestoreUpload, restoreUploadDirectory, restoreUploadName } from '../../src/modules/site-export/restore-upload-storage';
import { backupName, restoreSiteBackup, type BackupContext } from './archive';

type RestoreJob = {
  id:string; backupId:string; actorId:string; sessionId:string; state:'queued'|'running';
  format:SiteBackup['format']|null; sizeBytes:number|null;
  uploadedBytes:number|null;
};
const notAuthorized = () => new ApiError(403,'SITE_RESTORE_AUTH','The restore requires a live administrator session.');

async function requireRestoreAuthority(db:Pool,job:RestoreJob) {
  const client=await db.connect();
  try {
    await client.query('BEGIN');
    const actor=await currentQueuedActor(client,job.actorId,null,{
      sessionId:job.sessionId,tokenId:null,delegated:false,scopedProjects:null,
    });
    const access=new AccessService({pool:db});
    if (!actor || !await accountSessionProof(client,actor) || !await access.can(actor,'site-export.manage',{},client,'write'))
      throw notAuthorized();
    await access.requireAdminVerification(actor,{client,activity:false});
    const {rows:[settings]}=await client.query<{enabled:boolean}>('SELECT enabled FROM site_export_maintenance WHERE singleton');
    if (!settings?.enabled) throw notAuthorized();
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(()=>undefined);
    throw error;
  } finally { client.release(); }
}

async function fail(db:Pool,id:string,code:NonNullable<SiteRestore['errorCode']>) {
  await db.query(`UPDATE site_export_restore_jobs SET state='failed',session_id=NULL,
    error_code=$2,finished_at=clock_timestamp() WHERE id=$1 AND state='running'`,[id,code]);
}

async function removeUpload(directory?:string) {
  if (directory) await rm(directory,{force:true,recursive:true}).catch(()=>undefined);
}

async function pruneUploads(db:Pool,root?:string) {
  const {rows:expired} = await db.query<{id:string}>(`UPDATE site_export_restore_jobs SET
    state='failed',session_id=NULL,finished_at=clock_timestamp(),error_code='SITE_RESTORE_INTERRUPTED',
    upload_expires_at=NULL WHERE upload_expires_at<statement_timestamp() RETURNING id`);
  if (!root) return;
  for (const {id} of expired) await removeUpload(restoreUploadDirectory(root,id));
  const entries = await readdir(root,{withFileTypes:true}).catch(()=>[]);
  if (!entries.length) return;
  const {rows:active} = await db.query<{id:string}>(`SELECT id FROM site_export_restore_jobs
    WHERE state IN ('queued','running') AND uploaded_size_bytes IS NOT NULL`);
  const retained = new Set(active.map(({id})=>id));
  for (const entry of entries) {
    const id = restoreUploadName.exec(entry.name)?.[1];
    if (!id || !entry.isDirectory() || retained.has(id)) continue;
    const directory = restoreUploadDirectory(root,id);
    const info = await lstat(directory).catch(()=>undefined);
    if (info && info.mtimeMs<Date.now()-3600000) await removeUpload(directory);
  }
}

export async function workSiteRestore(db:Pool,context:BackupContext,directory:string,signal:AbortSignal) {
  const uploads = process.env.SITE_RESTORE_UPLOAD_DIR;
  await pruneUploads(db,uploads);
  const {rows:[job]}=await db.query<RestoreJob>(`SELECT j.id,j.backup_id AS "backupId",j.state,
    j.actor_id AS "actorId",j.session_id AS "sessionId",b.format,b.size_bytes::float8 AS "sizeBytes",
    j.uploaded_size_bytes::float8 AS "uploadedBytes"
    FROM site_export_restore_jobs j LEFT JOIN site_export_backups b ON b.id=j.backup_id AND b.state='ready'
    WHERE j.state IN ('queued','running') AND j.upload_expires_at IS NULL LIMIT 1`);
  if (!job) return false;
  const staged = job.uploadedBytes!==null && uploads ? restoreUploadDirectory(uploads,job.id) : undefined;
  if (job.state==='running') {
    await fail(db,job.id,'SITE_RESTORE_INTERRUPTED');
    await removeUpload(staged);
    return true;
  }
  await db.query("UPDATE site_export_restore_jobs SET state='running' WHERE id=$1",[job.id]);
  try {
    await requireRestoreAuthority(db,job);
    let source:string;
    if (job.uploadedBytes!==null) {
      if (!staged) throw Error('Site restore upload storage unavailable');
      source = await assembleRestoreUpload(staged,job.uploadedBytes,signal);
    } else {
      if (!job.format) throw Error('Backup unavailable');
      source = join(directory,backupName(job.backupId,job.format));
      const file = await lstat(source);
      if (!file.isFile() || file.size!==job.sizeBytes) throw Error('Backup unavailable');
    }
    await restoreSiteBackup(context,source,false,signal,{...job,uploaded:job.uploadedBytes!==null,
      beforeCutover:()=>requireRestoreAuthority(db,job)});
  } catch (error) {
    signal.throwIfAborted();
    await fail(db,job.id,error instanceof ApiError && error.getStatus()<500 ? 'SITE_RESTORE_AUTH' : 'SITE_RESTORE_FAILED');
  } finally {
    await removeUpload(staged);
  }
  return true;
}
