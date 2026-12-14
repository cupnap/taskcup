import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { Pool } from 'pg';
import { migrate } from '../../src/migrate';
import { syncPath } from './archive-format';

const databaseName = (url:string) => decodeURIComponent(new URL(url).pathname.slice(1));
export const activationFailure = 'Cannot activate the restored database. Close remaining database connections and check rename permissions.';
export const databaseArtifactScope = (url:string) => createHash('sha256').update(databaseName(url)).digest('hex').slice(0,12);

function quoteName(id:string) {
  if(!id || id.includes('\0') || Buffer.byteLength(id)>63) throw Error('Invalid PostgreSQL database name');
  return '"'+id.replaceAll('"','""')+'"';
}

export function withDatabase(connection:string,id:string) {
  const url=new URL(connection);
  url.pathname='/'+encodeURIComponent(id);
  return url.href;
}

export const controlDatabase = (url:string) => withDatabase(url,databaseName(url)==='postgres'?'template1':'postgres');

export function databasePool(connectionString:string) {
  const pool=new Pool({connectionString,max:2,connectionTimeoutMillis:5000});
  pool.on('error',()=>undefined);
  return pool;
}

export function pgTool(tool:'pg_dump'|'pg_restore',connection:string,args:string[],signal?:AbortSignal) {
  const url=new URL(connection);
  const password=url.searchParams.get('password') ?? decodeURIComponent(url.password);
  url.password='';
  if(url.searchParams.has('password')) {
    url.searchParams.delete('password');
    url.search=url.search.replaceAll('+','%20');
  }
  return new Promise<void>((resolve,reject)=>{
    const processEnv={PATH:process.env.PATH,LANG:process.env.LANG,PGPASSWORD:password};
    const child=spawn(tool,['--no-password','--dbname='+url.href,...args],{env:processEnv,signal,stdio:'ignore'});
    child.on('error',reject);
    child.on('close',code=>{
      if(code===0) resolve();
      else reject(Error(tool+' could not complete'));
    });
  });
}

const migrationsRoot=resolve(__dirname,'../../migrations');

async function assertSupportedSchema(pool:Pool) {
  const {rows}=await pool.query<{name:string}>('SELECT name FROM taskcup_migrations');
  if(!rows.length) throw Error('Taskcup schema is missing from the backup');
  const dirs=await readdir(migrationsRoot);
  const names=new Set((await Promise.all(dirs.map(dir=>readdir(join(migrationsRoot,dir))))).flat());
  if(rows.some(row=>!names.has(row.name))) throw Error('Taskcup backup requires a newer or different version');
}

export type ScratchDatabase = {
  name:string;
  pool:Pool;
  close():Promise<void>;
  dispose():Promise<void>;
};

function artifactName(prefix:'verify'|'restore'|'sandbox'|'previous',scope='') {
  return 'taskcup_'+prefix+'_'+scope+randomUUID().replaceAll('-','').slice(scope.length);
}

export async function createScratch(connection:string,prefix:'verify'|'restore'|'sandbox',scope?:string):Promise<ScratchDatabase> {
  const admin=databasePool(controlDatabase(connection));
  const name=artifactName(prefix,scope);
  let created=false;
  try {
    await admin.query('CREATE DATABASE '+quoteName(name)+' TEMPLATE template0');
    created=true;
    await admin.query('ALTER DATABASE '+quoteName(name)+' SET jit=off');
    await admin.query('ALTER DATABASE '+quoteName(name)+" SET idle_in_transaction_session_timeout='60s'");
    await admin.query('ALTER DATABASE '+quoteName(name)+" SET transaction_timeout='60s'");
  } catch(error) {
    if(created) await admin.query('DROP DATABASE '+quoteName(name)+' WITH (FORCE)').catch(()=>undefined);
    await admin.end();
    throw error;
  }
  const pool=databasePool(withDatabase(connection,name));
  let closing:Promise<void>|undefined;
  const close=()=>closing ??= pool.end();
  return {name,pool,close,async dispose() {
    try {
      await close();
      await admin.query('DROP DATABASE IF EXISTS '+quoteName(name)+' WITH (FORCE)');
    } finally {
      await admin.end();
    }
  }};
}

export async function loadScratch(connection:string,scratch:ScratchDatabase,path:string,signal?:AbortSignal) {
  const url=withDatabase(connection,scratch.name);
  // Do not inherit the live database's transaction deadlines during offline verification.
  // They are reinstated when the restored database is used by the application.
  const cmd=new URL(url);
  cmd.searchParams.set('options','-c transaction_timeout=0 -c idle_in_transaction_session_timeout=0');
  cmd.search=cmd.search.replaceAll('+','%20');
  await pgTool('pg_restore',cmd.href,['--no-owner','--no-privileges','--exit-on-error','--single-transaction',path],signal);
  await assertSupportedSchema(scratch.pool);
  await migrate(scratch.pool);
}

type Activation = {priorGeneration:string|null;onlineMarker?:string};

export async function recoverDatabaseAdmission(connection:string,marker:string) {
  const exists=await lstat(marker).catch((error:NodeJS.ErrnoException)=>{
    if(error.code!=='ENOENT') throw error;
  });
  if (!exists) return;
  const admin=databasePool(controlDatabase(connection));
  try {
    await admin.query('ALTER DATABASE '+quoteName(databaseName(connection))+' ALLOW_CONNECTIONS true');
    await rm(marker);
    await syncPath(dirname(marker));
  } finally { await admin.end(); }
}

async function closeLiveConnections(admin:Pool,marker:string,name:string) {
  await writeFile(marker,'',{flag:'wx',mode:0o600});
  await syncPath(marker);
  await syncPath(dirname(marker));
  await admin.query('ALTER DATABASE '+quoteName(name)+' ALLOW_CONNECTIONS false');
  await admin.query('SELECT pg_terminate_backend(pid,3000) FROM pg_stat_activity WHERE datname=$1',[name]);
  if ((await admin.query('SELECT 1 FROM pg_stat_activity WHERE datname=$1 LIMIT 1',[name])).rowCount)
    throw Error(activationFailure);
}

export async function activateDatabase(connection:string,candidate:ScratchDatabase,options:Activation) {
  const name=databaseName(connection);
  const current=quoteName(name);
  const previous=artifactName('previous',databaseArtifactScope(connection));
  await candidate.close();
  const admin=databasePool(controlDatabase(connection));
  try {
    if (options.onlineMarker) await closeLiveConnections(admin,options.onlineMarker,name);
    const client=await admin.connect();
    try {
      await client.query('BEGIN');
      await client.query('ALTER DATABASE '+current+' RENAME TO '+quoteName(previous));
      await client.query('ALTER DATABASE '+quoteName(candidate.name)+' RENAME TO '+current);
      if (options.onlineMarker) await client.query('ALTER DATABASE '+quoteName(previous)+' ALLOW_CONNECTIONS true');
      const metadata='taskcup-backup-retired:'+Date.now()+':'+(options.priorGeneration??'');
      await client.query('COMMENT ON DATABASE '+quoteName(previous)+" IS '"+metadata+"'");
      await client.query('COMMIT');
      return previous;
    } catch(error) {
      await client.query('ROLLBACK').catch(()=>undefined);
      throw Error(activationFailure,{cause:error});
    } finally { client.release(true); }
  } finally {
    await admin.end();
    if (options.onlineMarker) await recoverDatabaseAdmission(connection,options.onlineMarker);
  }
}

export async function pruneDatabaseArtifacts(connection:string,site:string,retireBefore:number) {
  const admin=databasePool(controlDatabase(connection));
  const scope=databaseArtifactScope(site);
  const managed='^taskcup_(?:verify|restore|sandbox|previous)_'+scope+'[a-f0-9]{20}$';
  const belongsToSite=new RegExp(managed);
  const protectedGenerations=new Set<string|null>();
  try {
    const {rows}=await admin.query<{name:string;metadata:string|null}>(
      `SELECT datname AS name,shobj_description(oid,'pg_database') AS metadata FROM pg_database
       WHERE datname~$1 OR (datname~'^taskcup_previous_[a-f0-9]{32}$' AND shobj_description(oid,'pg_database') IS NULL)`,[managed],
    );
    for (const {name,metadata} of rows) {
      if (name===databaseName(site)) continue;
      if (!belongsToSite.test(name)) {
        // Old rollback databases have no creation time or instance identifier.
        protectedGenerations.add(null);
        continue;
      }
      if (name.startsWith('taskcup_previous_')) {
        const retired=/^taskcup-backup-retired:(\d{13}):([a-f0-9-]{36})?$/.exec(metadata??'');
        if (!retired || Number(retired[1])>=retireBefore) {
          protectedGenerations.add(retired?.[2]??null);
          continue;
        }
      }
      await admin.query('DROP DATABASE '+quoteName(name)+' WITH (FORCE)');
    }
    return protectedGenerations;
  } finally { await admin.end(); }
}
