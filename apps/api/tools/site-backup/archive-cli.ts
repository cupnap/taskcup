import { setTimeout as sleep } from 'node:timers/promises';
import { resolve } from 'node:path';
import { appendAudit } from '../../src/core/audit';
import { captureSiteBackup, cleanSiteBackupArtifacts, readBackupContext, restoreSiteBackup, verifySiteBackup, withSiteBackupLock } from './archive';
import { activationFailure, databasePool } from './archive-database';
import { workSiteBackups } from './worker';

async function run(signal:AbortSignal) {
  const [, , command, file, format]=process.argv;
  const context=readBackupContext();
  if(command==='worker') {
    while(!signal.aborted) {
      const worked=await workSiteBackups(context,process.env.SITE_BACKUP_DIR!,signal).catch(()=>{
        if(!signal.aborted) console.error('Taskcup backup worker could not complete a cycle');
        return false;
      });
      if(!worked) await sleep(30000,undefined,{signal}).catch(()=>undefined);
    }
    return;
  }
  if(!file || !['backup','verify','restore','sandbox'].includes(command ?? ''))
    throw Error('Select backup, verify, restore or sandbox and provide an archive path');
  const path=resolve(file);
  const done=await withSiteBackupLock(context,async lifetime=>{
    await cleanSiteBackupArtifacts(context);
    if(command==='backup') {
      if(format!=='native' && format!=='xml') throw Error('Select backup format native or xml');
      const size=await captureSiteBackup(context,format,path,lifetime);
      const db=databasePool(context.live);
      try {
        const client=await db.connect();
        try {
          await appendAudit(client,null,{
            action:'site-export.manage',actorId:null,via:'system',credentialId:null,projectId:null,objectId:null,
            ip:null,userAgent:'other',details:{method:'CLI',route:'backup'},
          });
        } finally { client.release(); }
      } finally { await db.end(); }
      console.log('Backup created and verified ('+size+' bytes). Keep its secret key versions separately.');
    } else if(command==='verify') {
      console.log('Backup restored successfully in the isolated verification database ('+
        await verifySiteBackup(context,path,lifetime)+').');
    } else {
      if(process.env.RESTORE_CONFIRM!=='1') throw Error('Set RESTORE_CONFIRM=1 for a site restore');
      const sandbox=command==='sandbox';
      if(sandbox && process.env.SITE_SANDBOX!=='1') throw Error('Set SITE_SANDBOX=1 in a separate sandbox stack');
      const previous=await restoreSiteBackup(context,path,sandbox,lifetime);
      console.log('Site activated. The API is stopped. Rollback database retained: '+previous);
    }
    return true;
  },signal);
  if(!done) throw Error('Another site backup or restore is active');
}

if(require.main===module) {
  const abort=new AbortController();
  process.once('SIGTERM',()=>abort.abort());
  process.once('SIGINT',()=>abort.abort());
  void run(abort.signal).catch((error:unknown)=>{
    const descriptions=new Set([
      'Backup output already exists','Backup authentication failed. Check the archive and the configured secret keys.',
      'Invalid Taskcup backup archive','Taskcup backup requires a newer or different version',
      'Another site backup or restore is active','Sandbox restore requires an empty Taskcup database or an existing sandbox',
      'Set RESTORE_CONFIRM=1 for a site restore','Set SITE_SANDBOX=1 in a separate sandbox stack',
      'Select backup, verify, restore or sandbox and provide an archive path','Select backup format native or xml',
      activationFailure,
    ]);
    const message=error instanceof Error && descriptions.has(error.message) ? error.message : 'Taskcup backup operation failed';
    console.error(message);
    process.exitCode=1;
  });
}
