import {randomBytes, randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {claimFairOwner} from '../../apps/api/src/core/fair-queue.ts';
import {Database, EventBus} from '../../apps/api/src/core/database.ts';
import {SecretKeys, SecretStore} from '../../apps/api/src/modules/secrets/index.ts';
import {ConfluenceError, type CloudCredentials} from './provider.ts';
import type {ConfluenceLocale} from './web/copy.ts';
import {digest, type Context} from './security.ts';

type Owner = {installationId:string;sub:string};
type Install = {secret:string;apiToken:string;enabled:boolean};
type UserData = {edition:'cloud';value:CloudCredentials}|{edition:'data-center';value:{accessToken:string}};
export type Credential = UserData & {revision:string};
export type JobInput = {space:string;title:string;template:'brief'|'decision';locale:ConfluenceLocale;issueKey:string}
  | {space:string;title:string;releaseNotes:string};
export type Job = {id:string;installationId:string;sub:string;projectId:string;issueId:string|null;versionId:string|null;
  revision:string;input:JobInput;attempts:number;lease:string;ownerId:string};
type TxClient = Parameters<Parameters<Database['transaction']>[0]>[0]['client'];
type Connection = Pick<TxClient,'query'>;
const key = (installationId:string) => ({namespace:'confluence-install',reference:installationId});
const userKey = (owner:Owner) => ({namespace:'confluence-user',reference:owner.installationId+'/'+owner.sub});
const jobKey = (owner:Owner,id:string) => ({namespace:'confluence-job',reference:owner.installationId+'/'+owner.sub+'/'+id});
const columns = 'id,installation_id AS "installationId",user_id AS sub,project_id AS "projectId",issue_id AS "issueId",version_id AS "versionId"';
const ticket = () => randomBytes(32).toString('base64url');
const ownerValues = ({installationId,sub}:Owner):[string,string] => [installationId,sub];

export class Storage {
  readonly db=new Database(new EventBus());
  readonly secrets = new SecretStore(new SecretKeys());
  async start() {
    await this.db.pool.query(await readFile(new URL('./schema.sql',import.meta.url),'utf8'));
  }
  async cloudAppSecret(clientId:string, bootstrap?:string) {
    const ref={namespace:'confluence-application',reference:clientId};
    if (bootstrap) await this.secrets.put(this.db.pool,ref,bootstrap);
    return this.secrets.read(this.db.pool,ref);
  }
  async getInstall(installationId:string):Promise<Install|null> {
    const {rows:[row]}=await this.db.pool.query<{enabled:boolean}>(
      'SELECT enabled FROM confluence_installations WHERE id=$1',[installationId]);
    if (!row) return null;
    const credentials=await this.secrets.read(this.db.pool,key(installationId));
    return credentials?{...JSON.parse(credentials) as Omit<Install,'enabled'>,enabled:row.enabled}:null;
  }

  async lifecycle(id:string, installationId:string, event:string, secret:string, apiToken:string|undefined, callbackDigest:string) {
    return this.db.transaction(async ({client})=>{
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4150))',[installationId]);
      const exists=await client.query('SELECT FROM confluence_callbacks WHERE id=$1 AND installation_id=$2',[id,installationId]);
      if (exists.rowCount) return;
      if (event==='uninstalled') {
        await client.query('SELECT FROM confluence_installations WHERE id=$1 FOR UPDATE',[installationId]);
        await this.secrets.remove(client,key(installationId));
        await client.query(`DELETE FROM integration_secrets WHERE namespace='confluence-user'
          AND reference IN (SELECT installation_id::text||'/'||user_id::text FROM confluence_connections WHERE installation_id=$1)`,[installationId]);
        await client.query(`DELETE FROM integration_secrets WHERE namespace='confluence-job'
          AND reference IN (SELECT installation_id::text||'/'||user_id::text||'/'||id::text FROM confluence_jobs WHERE installation_id=$1)`,[installationId]);
        await client.query('DELETE FROM confluence_installations WHERE id=$1',[installationId]);
        await client.query(`INSERT INTO confluence_uninstalled(installation_id,callback_digest,expires_at)
          VALUES($1,$2,now()+interval '1 day') ON CONFLICT DO NOTHING`,[installationId,callbackDigest]);
        return;
      }
      if (event==='installed') await client.query('INSERT INTO confluence_installations(id) VALUES($1)',[installationId]);
      if (event==='enabled' || event==='disabled')
        await client.query('UPDATE confluence_installations SET enabled=$2 WHERE id=$1',[installationId,event==='enabled']);
      if (apiToken) await this.secrets.put(client,key(installationId),JSON.stringify({secret,apiToken}));
      await client.query('INSERT INTO confluence_callbacks(id,installation_id) VALUES($1,$2)',[id,installationId]);
    });
  }

  async removed(installationId:string, callbackDigest:string) {
    return !!(await this.db.pool.query('SELECT FROM confluence_uninstalled WHERE installation_id=$1 AND callback_digest=$2 AND expires_at>now()',
      [installationId,callbackDigest])).rowCount;
  }

  private async lock(client:Connection, owner:Owner) {
    const active=await client.query('SELECT FROM confluence_installations WHERE id=$1 AND enabled FOR SHARE',[owner.installationId]);
    if (!active.rowCount) throw new ConfluenceError(404,'NOT_FOUND');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4151))',[ownerValues(owner).join('/')]);
  }

  private async read(client:Connection, owner:Owner):Promise<Credential|null> {
    const {rows:[row]}=await client.query<{revision:string}>(
      'SELECT revision FROM confluence_connections WHERE installation_id=$1 AND user_id=$2',ownerValues(owner));
    if (!row) return null;
    const raw=await this.secrets.read(client,userKey(owner));
    return raw?{...JSON.parse(raw) as UserData,revision:row.revision}:null;
  }

  async credential(owner:Owner) {
    return this.db.transaction(async ({client})=>{
      await this.lock(client,owner);
      return this.read(client,owner);
    });
  }

  private async save(client:TxClient,owner:Owner,secret:UserData) {
    await client.query(`INSERT INTO confluence_connections(installation_id,user_id,edition) VALUES($1,$2,$3)
      ON CONFLICT(installation_id,user_id) DO UPDATE SET edition=excluded.edition,revision=gen_random_uuid(),
      refresh_id=NULL,refresh_until=NULL`,[...ownerValues(owner),secret.edition]);
    await this.secrets.put(client,userKey(owner),JSON.stringify(secret));
  }

  private async checkRevision(client:Connection,owner:Owner,revision:string|null) {
    const {rows:[row]}=await client.query<{revision:string}>(
      'SELECT revision FROM confluence_connections WHERE installation_id=$1 AND user_id=$2',ownerValues(owner));
    if ((row?.revision??null)!==revision) throw new ConfluenceError(409,'CONFLUENCE_CONNECTION_CHANGED');
  }

  async change(owner:Owner,revision:string|null,secret?:UserData) {
    await this.db.transaction(async ({client})=>{
      await this.lock(client,owner);
      await this.checkRevision(client,owner,revision);
      await client.query('DELETE FROM confluence_oauth WHERE installation_id=$1 AND user_id=$2',ownerValues(owner));
      if (secret) await this.save(client,owner,secret);
      else {
        await this.secrets.remove(client,userKey(owner));
        await client.query('DELETE FROM confluence_connections WHERE installation_id=$1 AND user_id=$2',ownerValues(owner));
      }
    });
  }

  async refresh(owner:Owner, revision:string, lease:string, replace?:CloudCredentials) {
    return this.db.transaction(async ({client})=>{
      await this.lock(client,owner);
      if (replace) {
        const result=await client.query(`UPDATE confluence_connections SET refresh_id=NULL,refresh_until=NULL
          WHERE installation_id=$1 AND user_id=$2 AND revision=$3 AND refresh_id=$4`,[...ownerValues(owner),revision,lease]);
        if (result.rowCount) await this.secrets.put(client,userKey(owner),JSON.stringify({edition:'cloud',value:replace}));
        return !!result.rowCount;
      }
      const current=await this.read(client,owner);
      if (current?.edition!=='cloud' || current.revision!==revision || current.value.expiresAt>Date.now()+60_000) return false;
      return !!(await client.query(`UPDATE confluence_connections SET refresh_id=$4,refresh_until=now()+interval '30 seconds'
        WHERE installation_id=$1 AND user_id=$2 AND revision=$3 AND (refresh_until IS NULL OR refresh_until<now())`,
      [...ownerValues(owner),revision,lease])).rowCount;
    });
  }

  async begin(owner:Owner,revision:string|null) {
    return this.db.transaction(async ({client})=>{
      await this.lock(client,owner);
      await this.checkRevision(client,owner,revision);
      await client.query('DELETE FROM confluence_oauth WHERE installation_id=$1 AND user_id=$2',ownerValues(owner));
      const value=ticket();
      await client.query(`INSERT INTO confluence_oauth(digest,installation_id,user_id,stage,expires_at)
        VALUES($1,$2,$3,'start',now()+interval '5 minutes')`,[digest(value),...ownerValues(owner)]);
      return value;
    });
  }

  async authorize(start:string) {
    const state=ticket(), browser=ticket();
    const result=await this.db.pool.query(`UPDATE confluence_oauth SET digest=$2,browser=$3,stage='authorize',expires_at=now()+interval '10 minutes'
      WHERE digest=$1 AND stage='start' AND expires_at>now() AND EXISTS
      (SELECT FROM confluence_installations i WHERE i.id=installation_id AND i.enabled)`,[digest(start),digest(state),digest(browser)]);
    return result.rowCount?{state,browser}:null;
  }

  async exchange(state:string,browser:string) {
    const {rows:[owner]}=await this.db.pool.query<Owner>(`UPDATE confluence_oauth SET stage='exchange' WHERE digest=$1 AND browser=$2
      AND stage='authorize' AND expires_at>now() AND EXISTS (SELECT FROM confluence_installations i WHERE i.id=installation_id AND i.enabled)
      RETURNING installation_id AS "installationId",user_id AS sub`,[digest(state),digest(browser)]);
    return owner??null;
  }

  async finishOAuth(owner:Owner,state:string,value:CloudCredentials) {
    return this.db.transaction(async ({client})=>{
      await this.lock(client,owner);
      const result=await client.query(`DELETE FROM confluence_oauth WHERE digest=$1 AND stage='exchange' AND expires_at>now()
        AND installation_id=$2 AND user_id=$3`,[digest(state),...ownerValues(owner)]);
      if (!result.rowCount) return false;
      await this.save(client,owner,{edition:'cloud',value});
      return true;
    });
  }

  async enqueue(context:Context,id:string, input:JobInput, versionId?:string) {
    const receipt=context.receipt;
    if (!receipt) throw new ConfluenceError(403,'FORBIDDEN');
    await this.db.transaction(async ({client})=>{
      await this.lock(client,context);
      const current=await this.read(client,context);
      if (!current) throw new ConfluenceError(401,'CONFLUENCE_CONNECT');
      const {rows:[existing]}=await client.query<{project_id:string;issue_id:string|null;version_id:string|null;revision:string}>(
        'SELECT project_id,issue_id,version_id,revision FROM confluence_jobs WHERE installation_id=$1 AND user_id=$2 AND id=$3',
        [...ownerValues(context),id]);
      if (existing) {
        if (existing.project_id!==context.projectId || existing.issue_id!==(context.issueId??null) ||
          existing.version_id!==(versionId??null) || existing.revision!==current.revision) throw new ConfluenceError(409,'JOB_ID_REUSED');
        return;
      }
      const pending=await client.query(`SELECT FROM confluence_jobs WHERE installation_id=$1 AND user_id=$2 AND status='pending' LIMIT 10`,ownerValues(context));
      if (pending.rowCount===10) throw new ConfluenceError(429,'CONFLUENCE_QUEUE_FULL');
      const ownerId=context.installationId+'/'+context.projectId;
      await client.query(`INSERT INTO confluence_job_owners(id,installation_id) VALUES($1,$2) ON CONFLICT DO NOTHING`,
        [ownerId,context.installationId]);
      // Serialize admission within the same project lane without locking other projects.
      await client.query('SELECT FROM confluence_job_owners WHERE id=$1 FOR UPDATE',[ownerId]);
      const projectLimit=await client.query("SELECT FROM confluence_jobs WHERE owner_id=$1 AND status='pending' LIMIT 100",[ownerId]);
      if (projectLimit.rowCount===100) throw new ConfluenceError(429,'CONFLUENCE_QUEUE_FULL');
      await client.query(`INSERT INTO confluence_jobs(id,installation_id,user_id,project_id,issue_id,version_id,revision,input)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
      [id,...ownerValues(context),context.projectId,context.issueId??null,versionId??null,current.revision,input]);
      await this.secrets.put(client,jobKey(context,id),receipt);
    });
    return {id,status:'pending'};
  }

  async status(context:Context,id:string) {
    const {rows:[row]}=await this.db.pool.query(`SELECT id,status,result,error_code AS "errorCode" FROM confluence_jobs WHERE id=$1
      AND installation_id=$2 AND user_id=$3 AND project_id=$4 AND issue_id IS NOT DISTINCT FROM $5::uuid`,
    [id,...ownerValues(context),context.projectId,context.issueId??null]);
    if (!row) throw new ConfluenceError(404,'NOT_FOUND');
    return row;
  }

  claim() {
    return this.db.transaction(async ({client})=>{
      const owner=await claimFairOwner<{id:string}>(client,{
        table:'confluence_job_owners',lastServed:'last_served_at',
        ready:`EXISTS (SELECT FROM confluence_installations i WHERE i.id=owner.installation_id AND i.enabled)
          AND EXISTS (SELECT FROM confluence_jobs j WHERE j.owner_id=owner.id AND j.status='pending' AND j.ready_at<=now())
          AND NOT EXISTS (SELECT FROM confluence_jobs j WHERE j.owner_id=owner.id AND j.status='pending'
            AND j.lease IS NOT NULL AND j.ready_at>now())`,
      });
      if (!owner) return;
      const {rows:[job]}=await client.query<Job>(`WITH next AS (
        SELECT installation_id,user_id,id FROM confluence_jobs
        WHERE owner_id=$1 AND status='pending' AND ready_at<=now()
        ORDER BY ready_at,created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
      ) UPDATE confluence_jobs j SET lease=$2,attempts=j.attempts+1,ready_at=now()+interval '2 minutes'
        FROM next n WHERE (j.installation_id,j.user_id,j.id)=(n.installation_id,n.user_id,n.id)
        RETURNING ${columns.split(',').map(column=>'j.'+column).join(',')},revision,input,attempts,lease,owner_id AS "ownerId"`,
      [owner.id,randomUUID()]);
      if (job) await client.query('UPDATE confluence_job_owners SET last_served_at=clock_timestamp() WHERE id=$1',[owner.id]);
      return job;
    });
  }

  async complete(job:Job, result:object|null, code?:string, retry=false) {
    await this.db.transaction(async ({client})=>{
      const installation=await client.query('SELECT FROM confluence_installations WHERE id=$1 FOR SHARE',[job.installationId]);
      if (!installation.rowCount) return;
      const completed=await client.query(`UPDATE confluence_jobs SET status=$5,lease=NULL,error_code=$6,result=$7,
      ready_at=now()+$8*interval '1 second',input=CASE WHEN $5='pending' THEN input ELSE '{}'::jsonb END
      WHERE id=$1 AND installation_id=$2 AND user_id=$3 AND lease=$4`,[job.id,...ownerValues(job),job.lease,
        retry?'pending':result?'completed':'failed',code??null,result,Math.min(60,2**job.attempts)]);
      if (!retry && completed.rowCount) await this.secrets.remove(client,jobKey(job,job.id));
    });
  }

  receipt(job:Job) {
    return this.secrets.read(this.db.pool,jobKey(job,job.id));
  }

  async purge() {
    await this.db.pool.query("DELETE FROM confluence_oauth WHERE expires_at<now()");
    await this.db.pool.query("DELETE FROM confluence_uninstalled WHERE expires_at<now()");
    await this.db.pool.query("DELETE FROM confluence_callbacks WHERE created_at<now()-interval '1 day'");
    await this.db.pool.query(`WITH expired AS (DELETE FROM confluence_jobs WHERE created_at<now()-interval '30 days'
      RETURNING installation_id::text||'/'||user_id::text||'/'||id::text AS reference)
      DELETE FROM integration_secrets s USING expired e WHERE s.namespace='confluence-job' AND s.reference=e.reference`);
  }
}
