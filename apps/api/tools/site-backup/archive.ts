import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, opendir, readdir, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { appendAudit } from '../../src/core/audit';
import { appendEvents } from '../../src/core/outbox';
import { archiveDirectoryMode, archiveFileMode } from '../../src/core/archive-file-permissions';
import { SecretKeys } from '../../src/modules/secrets';
import { activeAttachmentDirectory, activeAttachmentGeneration, generationDirectory } from '../../src/modules/site-export/archive-storage';
import { sanitizeSandbox } from './sandbox';
import { copyBackupAttachments, detachBackupS3, validateBackupAttachments, validateBackupKeys } from './archive-attachments';
import { activateDatabase, controlDatabase, createScratch, databaseArtifactScope, databasePool, loadScratch, pgTool,
  pruneDatabaseArtifacts, recoverDatabaseAdmission, withDatabase } from './archive-database';
import { dumpEntry, packBackup, syncPath, unpackBackup, type BackupFormat } from './archive-format';

export type BackupContext = {
  live:string;
  verifier:string;
  attachmentRoot:string;
  workRoot:string;
  keys:SecretKeys;
};

export const backupName = (id:string,format:BackupFormat) => id+(format==='native'?'.tar.gz':'.xml.gz');

export function readBackupContext():BackupContext {
  const {DATABASE_URL,SITE_BACKUP_VERIFY_DATABASE_URL,ATTACHMENTS_DIR,SITE_BACKUP_DIR}=process.env;
  if(!DATABASE_URL || !SITE_BACKUP_VERIFY_DATABASE_URL || !ATTACHMENTS_DIR || !SITE_BACKUP_DIR)
    throw Error('Taskcup backup storage and PostgreSQL connections are required');
  return {live:DATABASE_URL,verifier:SITE_BACKUP_VERIFY_DATABASE_URL,attachmentRoot:ATTACHMENTS_DIR,
    workRoot:join(SITE_BACKUP_DIR,'.work'),keys:new SecretKeys()};
}

const missing = (error:unknown) => (error as NodeJS.ErrnoException)?.code==='ENOENT';
const cutoverMarker = (context:BackupContext) => join(context.workRoot,'online-cutover');
const uuidPattern = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const temporaryOutput = new RegExp('^\\.backup-'+uuidPattern+'$');
const attachmentGeneration = new RegExp('^\\.taskcup-attachment-('+uuidPattern+')$');
const rootAttachment = new RegExp('^'+uuidPattern+'(?:\\.thumbnail)?(?:\\.sealed)?$');

async function entries(directory:string) {
  return readdir(directory,{withFileTypes:true}).catch((error:unknown)=>{
    if (!missing(error)) throw error;
    return [];
  });
}

const attachmentGenerationOrEmpty = (db:Pool) => activeAttachmentGeneration(db).catch((error:unknown)=>{
  if ((error as NodeJS.ErrnoException)?.code!=='42P01') throw error;
  return null;
});

export async function cleanSiteBackupArtifacts(context:BackupContext,directory?:string) {
  await recoverDatabaseAdmission(context.live,cutoverMarker(context));
  const configuredDays=Number(process.env.SITE_BACKUP_ROLLBACK_RETENTION_DAYS);
  const retentionDays=Number.isInteger(configuredDays) && configuredDays>=1 && configuredDays<=3650 ? configuredDays : 7;
  const retireBefore=Date.now()-retentionDays*86400000;
  const protectedGenerations=await pruneDatabaseArtifacts(context.live,context.live,retireBefore);
  await pruneDatabaseArtifacts(context.verifier,context.live,retireBefore).catch(()=>{
    console.error('Taskcup backup verifier cleanup could not finish');
  });
  for (const entry of await entries(context.workRoot)) {
    if (entry.isDirectory() && entry.name.startsWith('backup-'))
      await rm(join(context.workRoot,entry.name),{recursive:true,force:true});
  }
  if (directory) for (const entry of await entries(directory)) {
    if (entry.isFile() && temporaryOutput.test(entry.name)) await rm(join(directory,entry.name),{force:true});
  }
  const live=databasePool(context.live);
  try {
    const active=await attachmentGenerationOrEmpty(live);
    if (active) protectedGenerations.add(active);
    const outdatedRoot=!!active && !protectedGenerations.has(null);
    const directories=await opendir(context.attachmentRoot).catch((error:unknown)=>{
      if (!missing(error)) throw error;
    });
    if (directories) for await (const entry of directories) {
      const generation=attachmentGeneration.exec(entry.name)?.[1];
      const staleGeneration=entry.isDirectory() && generation && !protectedGenerations.has(generation);
      const staleRootAttachment=outdatedRoot && entry.isFile() && rootAttachment.test(entry.name);
      if (!staleGeneration && !staleRootAttachment) continue;
      const path=join(context.attachmentRoot,entry.name);
      if ((await lstat(path)).mtimeMs<retireBefore) await rm(path,{recursive:true,force:true});
    }
  } finally { await live.end(); }
}

async function workspace<T>(context:BackupContext,action:(path:string)=>Promise<T>) {
  await mkdir(context.workRoot,{recursive:true,mode:0o700});
  const path=await mkdtemp(join(context.workRoot,'backup-'));
  try { return await action(path); }
  finally { await rm(path,{force:true,recursive:true}); }
}

export async function withSiteBackupLock<T>(context:BackupContext,action:(signal:AbortSignal)=>Promise<T>,signal?:AbortSignal) {
  const pool=databasePool(controlDatabase(context.live));
  try {
    const client=await pool.connect();
    const lockState=new AbortController();
    const disconnect=()=>lockState.abort();
    client.on('error',disconnect);
    client.on('end',disconnect);
    const lifetime=signal ? AbortSignal.any([lockState.signal,signal]) : lockState.signal;
    try {
      const lockName='taskcup.site-backup:'+new URL(context.live).pathname;
      const {rows:[row]}=await client.query<{locked:boolean}>('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked',[lockName]);
      lifetime.throwIfAborted();
      return row?.locked ? await action(lifetime) : undefined;
    } finally {
      client.off('error',disconnect);
      client.off('end',disconnect);
      client.release(true);
    }
  } finally {
    await pool.end();
  }
}

export async function captureSiteBackup(context:BackupContext,format:BackupFormat,destination:string,signal?:AbortSignal) {
  if(await lstat(destination).catch(error=>{if(!missing(error)) throw error;})) throw Error('Backup output already exists');
  return workspace(context,async stage=>{
    const live=databasePool(context.live);
    const verifier=await createScratch(context.verifier,'verify',databaseArtifactScope(context.live));
    const temporary=join(dirname(destination),'.backup-'+randomUUID());
    try {
      const source=await activeAttachmentDirectory(live,context.attachmentRoot);
      const files=join(stage,'attachments');
      await mkdir(files,{mode:0o700});
      const dump=(connection:string)=>pgTool('pg_dump',connection,['--format=custom','--compress=1','--no-owner',
        '--no-privileges','--lock-wait-timeout=5s','--file='+join(stage,dumpEntry)],signal);
      await dump(context.live);
      await loadScratch(context.verifier,verifier,join(stage,dumpEntry),signal);
      const {names,reconciled}=await copyBackupAttachments(verifier.pool,live,source,files,context.keys,signal);
      // A concurrent delete has removed bytes already. The verified database
      // now reflects that committed delete and is the source of the archive.
      if (reconciled) await dump(withDatabase(context.verifier,verifier.name));
      await validateBackupKeys(verifier.pool,context.keys);
      await packBackup(format,stage,[dumpEntry,...names],temporary,context.keys,signal);
      // Check the compressed bytes that will be available to operators, not
      // merely the original files from which the archive was generated.
      const decoded=join(stage,'verified');
      await unpackBackup(temporary,decoded,context.keys,signal);
      await validateBackupAttachments(verifier.pool,join(decoded,'attachments'),context.keys,false,signal);
      signal?.throwIfAborted();
      await syncPath(temporary);
      await link(temporary,destination);
      await syncPath(dirname(destination));
      return (await stat(destination)).size;
    } finally {
      try {
        await rm(temporary,{force:true});
      } finally {
        await verifier.dispose().finally(()=>live.end());
      }
    }
  });
}

export async function verifySiteBackup(context:BackupContext,path:string,signal?:AbortSignal) {
  return workspace(context,async stage=>{
    const format=await unpackBackup(path,stage,context.keys,signal);
    signal?.throwIfAborted();
    const scratch=await createScratch(context.verifier,'verify',databaseArtifactScope(context.live));
    try {
      await loadScratch(context.verifier,scratch,join(stage,dumpEntry),signal);
      await validateBackupKeys(scratch.pool,context.keys);
      await validateBackupAttachments(scratch.pool,join(stage,'attachments'),context.keys,false,signal);
      return format;
    } finally {
      await scratch.dispose();
    }
  });
}

async function assertSandboxDestination(live:Pool) {
  const {rows:[tables]}=await live.query<{marker:string|null;users:string|null}>(
    "SELECT to_regclass('site_export_sandbox')::text AS marker,to_regclass('users')::text AS users",
  );
  if(!tables?.users || (tables.marker && (await live.query('SELECT 1 FROM site_export_sandbox WHERE singleton')).rowCount)) return;
  if((await live.query('SELECT 1 FROM users LIMIT 1')).rowCount)
    throw Error('Sandbox restore requires an empty Taskcup database or an existing sandbox');
}

type OnlineRestore = {
  id:string; backupId:string; actorId:string; uploaded?:boolean; beforeCutover():Promise<void>;
};

async function commitRestoreMetadata(client:PoolClient,generation:string,sandbox:boolean,online?:OnlineRestore) {
  await client.query('BEGIN');
  try {
    await client.query(`TRUNCATE site_export_backups,site_export_restore_jobs,outbox_claims,outbox_events,outbox_dead_letters,
        webhook_delivery_dedup,devops_workflow_receipts;
      DELETE FROM sessions;
      UPDATE outbox_consumers SET writer_xid='0',position=0,start_snapshot=NULL;
      UPDATE site_export_schedule SET enabled=false,next_run_at=NULL,revision=gen_random_uuid(),owner_id=NULL WHERE singleton`);
    await client.query('UPDATE site_export_maintenance SET enabled=$1,message=\'\',revision=gen_random_uuid() WHERE singleton',[!sandbox]);
    await client.query(`INSERT INTO site_export_attachment_storage(generation) VALUES($1)
      ON CONFLICT(singleton) DO UPDATE SET generation=excluded.generation`,[generation]);
    if (online) await client.query(`INSERT INTO site_export_restore_jobs(id,backup_id,actor_id,state,finished_at)
      VALUES($1,$2,$3,'completed',clock_timestamp())`,[online.id,online.backupId,online.actorId]);
    if (!sandbox) await appendAudit(client,null,{
      action:'site-export.manage',actorId:online?.actorId??null,via:online?'session':'system',credentialId:null,projectId:null,objectId:online?.id??null,
      ip:null,userAgent:'other',details:online ? {method:'POST',route:online.uploaded
        ? '/admin/site-export/restores/uploads/:uploadId/finish' : '/admin/site-export/backups/:backupId/restore'}
        : {method:'CLI',route:'restore'},
    });
    await appendEvents(client,[{type:'site-export.site.restored',payload:{sandbox}}]);
    await client.query('COMMIT');
  } catch(error) {
    await client.query('ROLLBACK').catch(()=>undefined);
    throw error;
  }
}

async function installGeneration(root:string,destination:string,attachmentFiles?:string,signal?:AbortSignal) {
  await mkdir(destination,{mode:archiveDirectoryMode()});
  if(attachmentFiles) for await(const entry of await opendir(attachmentFiles)) {
    signal?.throwIfAborted();
    const path=join(destination,entry.name);
    await copyFile(join(attachmentFiles,entry.name),path,constants.COPYFILE_EXCL|constants.COPYFILE_FICLONE);
    await chmod(path,archiveFileMode());
    await syncPath(path);
  }
  await syncPath(destination);
  await syncPath(root);
}

export async function restoreSiteBackup(context:BackupContext,path:string,sandbox:boolean,signal?:AbortSignal,online?:OnlineRestore) {
  if(sandbox) {
    const live=databasePool(context.live);
    try { await assertSandboxDestination(live); }
    finally { await live.end(); }
  }
  return workspace(context,async stage=>{
    await unpackBackup(path,stage,context.keys,signal);
    const connection=sandbox?context.verifier:context.live;
    const scope=databaseArtifactScope(context.live);
    const source=await createScratch(connection,sandbox?'verify':'restore',scope);
    const generation=randomUUID();
    const destination=generationDirectory(context.attachmentRoot,generation);
    let candidate=source;
    let switching=false;
    try {
      await loadScratch(connection,source,join(stage,dumpEntry),signal);
      const attachments=join(stage,'attachments');
      await validateBackupKeys(source.pool,context.keys);
      await validateBackupAttachments(source.pool,attachments,context.keys,false,signal);
      if(sandbox) {
        candidate=await createScratch(context.live,'sandbox',scope);
        await sanitizeSandbox(source.pool,candidate.pool);
      } else {
        await detachBackupS3(candidate.pool);
      }
      await installGeneration(context.attachmentRoot,destination,sandbox?undefined:attachments,signal);
      const client=await candidate.pool.connect();
      try { await commitRestoreMetadata(client,generation,sandbox,online); }
      finally { client.release(); }
      const live=databasePool(context.live);
      let priorGeneration:string|null;
      try { priorGeneration=await attachmentGenerationOrEmpty(live); }
      finally { await live.end(); }
      await online?.beforeCutover();
      signal?.throwIfAborted();
      // Leave this generation intact once the commit is attempted. A dropped
      // connection can hide a successful commit, and startup reads its pointer
      // from the database, making the switch safe even in that case.
      switching=true;
      return await activateDatabase(context.live,candidate,{priorGeneration,onlineMarker:online ? cutoverMarker(context) : undefined});
    } finally {
      try {
        if(!switching) await rm(destination,{force:true,recursive:true});
      } finally {
        try { if(candidate!==source) await candidate.dispose(); }
        finally { await source.dispose(); }
      }
    }
  });
}
