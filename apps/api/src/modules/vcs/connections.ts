import { Inject, Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import {
  vcsCiHistoryProviders, vcsConnectionCreateSchema, vcsConnectionUpdateSchema, vcsDefaultUrls, vcsProjectMappingSchema,
  type VcsConnection, type VcsDeliverySummary, type VcsJobKind, type VcsProvider, type VcsRepositorySummary,
} from '@taskcup/shared';
import { ApiError, Database, parse, wakeWorkOnCommit } from '../../core';
import { outboundUrl } from '../../core/outbound-policy';
import { queryPage } from '../../core/pagination';
import { SecretStore } from '../secrets';
import { ProviderFailure, retryAtParams, retryAtSql, type RetryAt } from './provider-api';

export type VcsConnectionConfig = {
  id:string; provider:VcsProvider; baseUrl:string; publicUrl:string; smartCommits:boolean; version:number; ciHistoryDays:number;
};
type Page = {cursor?:string; limit:number};
type Connection = Pick<PoolClient,'query'>;
const configured = (namespace:string) => `EXISTS (SELECT 1 FROM integration_secrets s
  WHERE s.namespace='${namespace}' AND s.reference=c.id::text)`;
const publicUrlSql = `coalesce(public_url,detected_public_url,CASE
  WHEN provider='github' AND base_url='https://api.github.com' THEN 'https://github.com'
  WHEN provider='bitbucket' AND base_url='https://api.bitbucket.org' THEN 'https://bitbucket.org'
  ELSE base_url END)`;
const configColumns = `id,provider,base_url AS "baseUrl",${publicUrlSql} AS "publicUrl",
  smart_commits AS "smartCommits",credential_version AS version,ci_history_days AS "ciHistoryDays"`;
const connectionSql = `SELECT c.id,c.name,c.provider,c.base_url AS "baseUrl",
  ${publicUrlSql} AS "publicUrl",c.public_url AS "publicUrlOverride",c.smart_commits AS "smartCommits",c.ci_history_days AS "ciHistoryDays",
  ${configured('vcs.api')} AS "apiTokenConfigured",
  ${configured('vcs.webhook')} AS "webhookSecretConfigured",
  '/api/vcs/hooks/' || c.id AS "webhookPath",
  coalesce((SELECT jsonb_agg(jsonb_build_object('kind',j.kind,'status',j.status,'error',j.error,
    'updatedAt',j.updated_at) ORDER BY j.kind) FROM vcs_jobs j WHERE j.connection_id=c.id),'[]'::jsonb) AS jobs
  FROM vcs_connections c`;
const repositorySql = `SELECT r.id,r.external_id AS "externalId",r.name,r.path,r.url,
  ARRAY(SELECT m.project_id FROM vcs_repository_projects m WHERE m.repository_id=r.id ORDER BY m.project_id) AS "projectIds"
  FROM vcs_repositories r WHERE r.connection_id=$1`;
export const missingConnection = () => new ApiError(404,'NOT_FOUND','Git connection not found');
export const vcsWork = 'vcs.jobs';
const missingRepository = () => new ApiError(404,'NOT_FOUND','Git repository not found');
const secretRef = (kind:'api'|'webhook', id:string) => ({namespace:'vcs.'+kind,reference:id.toLowerCase()});
function checkHistoryProvider(provider:VcsProvider, days:number|undefined) {
  if (days && !vcsCiHistoryProviders.includes(provider))
    throw new ApiError(400,'INVALID_INPUT','This Git provider does not support configurable CI history');
}

export async function queueVcsJob(client:PoolClient,id:string,kind:VcsJobKind) {
  await client.query(
    `INSERT INTO vcs_jobs(connection_id,kind,status,next_at,full_sync) VALUES($1,$2,'queued',clock_timestamp(),$2='sync')
     ON CONFLICT(connection_id,kind) DO UPDATE SET
       full_sync=vcs_jobs.full_sync OR excluded.full_sync,
       status=CASE WHEN vcs_jobs.status IN ('queued','retrying','running') THEN vcs_jobs.status ELSE 'queued' END,
       next_at=CASE WHEN vcs_jobs.status IN ('queued','retrying','running') THEN vcs_jobs.next_at ELSE clock_timestamp() END,
       error=CASE WHEN vcs_jobs.status IN ('queued','retrying','running') THEN vcs_jobs.error END,
       attempts=CASE WHEN vcs_jobs.status IN ('queued','retrying','running') THEN vcs_jobs.attempts ELSE 0 END,
       updated_at=clock_timestamp()`,[id,kind],
  );
  wakeWorkOnCommit(client,vcsWork);
}

export function vcsBaseUrl(input:string) {
  try {
    const url = outboundUrl(input);
    if (url.search || url.hash || /[?#]/.test(input)) throw Error();
    return url.href.replace(/\/+$/,'');
  } catch {
    throw new ApiError(400,'INVALID_INPUT','Invalid Git provider URL');
  }
}

@Injectable()
export class VcsConnections {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(SecretStore) private readonly secrets:SecretStore,
  ) {}

  list(page:Page) {
    return queryPage<VcsConnection>(this.db,{sql:connectionSql+' WHERE c.jira_publisher_id IS NULL'},page,{keys:[{column:'name'}],id:{column:'id'}});
  }

  async get(id:string, client:Connection = this.db.pool) {
    const {rows:[connection]} = await client.query<VcsConnection>(connectionSql+' WHERE c.id=$1 AND c.jira_publisher_id IS NULL',[id]);
    if (!connection) throw missingConnection();
    return connection;
  }

  async config(id:string, client:Connection = this.db.pool, lock:boolean|'update' = false) {
    const {rows:[connection]} = await client.query<VcsConnectionConfig>(
      'SELECT '+configColumns+' FROM vcs_connections WHERE id=$1 AND jira_publisher_id IS NULL'+
        (lock==='update' ? ' FOR UPDATE' : lock ? ' FOR SHARE' : ''),[id],
    );
    return connection;
  }

  apiToken(id:string,client:Connection=this.db.pool) {
    return this.secrets.read(client,secretRef('api',id));
  }
  webhookSecret(id:string) {
    return this.secrets.read(this.db.pool,secretRef('webhook',id));
  }

  async checkBackoff(id:string) {
    const {rows:[row]} = await this.db.pool.query<{until_at:Date}>(
      'SELECT until_at FROM vcs_provider_backoff WHERE connection_id=$1 AND until_at>statement_timestamp()',[id],
    );
    if (row) throw new ProviderFailure('VCS_RATE_LIMIT',true,{afterMs:0,notBefore:row.until_at});
  }
  async deferProvider(id:string, version:number, until:RetryAt) {
    await this.db.transaction(({client}) => client.query(
      `INSERT INTO vcs_provider_backoff(connection_id,until_at) SELECT id,${retryAtSql(3,4)} FROM vcs_connections
       WHERE id=$1 AND credential_version=$2
       ON CONFLICT(connection_id) DO UPDATE SET until_at=greatest(vcs_provider_backoff.until_at,excluded.until_at)`,
      [id,version,...retryAtParams(until)],
    ));
  }

  async create(input:unknown) {
    const {name,provider,baseUrl,publicUrl,smartCommits,apiToken,webhookSecret,ciHistoryDays} = parse(vcsConnectionCreateSchema,input);
    checkHistoryProvider(provider,ciHistoryDays);
    const url = vcsBaseUrl(baseUrl ?? vcsDefaultUrls[provider]);
    return this.db.transaction(async ({client}) => {
      const {rows:[connection]} = await client.query<{id:string}>(
        'INSERT INTO vcs_connections(name,provider,base_url,smart_commits,public_url,ci_history_days) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',
        [name,provider,url,smartCommits,publicUrl ? vcsBaseUrl(publicUrl) : null,ciHistoryDays],
      );
      const {id} = connection!;
      if (apiToken) await this.secrets.put(client,secretRef('api',id),apiToken);
      await this.secrets.put(client,secretRef('webhook',id),webhookSecret);
      await client.query(
        `INSERT INTO vcs_jobs(connection_id,kind,status,next_at) VALUES ($1,'sync','queued',clock_timestamp())`,[id],
      );
      wakeWorkOnCommit(client,vcsWork);
      return this.get(id,client);
    });
  }

  async update(id:string, input:unknown) {
    const {name,publicUrl,smartCommits,apiToken,webhookSecret,ciHistoryDays,expectedCiHistoryDays} = parse(vcsConnectionUpdateSchema,input);
    if (ciHistoryDays!==undefined && expectedCiHistoryDays===undefined)
      throw new ApiError(400,'INVALID_INPUT','The previous CI history setting is required');
    return this.db.transaction(async ({client}) => {
      const current = await this.config(id,client,'update');
      if (!current) throw missingConnection();
      if (ciHistoryDays!==undefined && expectedCiHistoryDays!==current.ciHistoryDays)
        throw new ApiError(409,'VCS_HISTORY_STALE','CI history settings changed. Reload the connection before saving.');
      checkHistoryProvider(current.provider,ciHistoryDays);
      await client.query(
        `UPDATE vcs_connections SET name=coalesce($2,name),smart_commits=coalesce($3,smart_commits),
          credential_version=credential_version+CASE WHEN $4 THEN 1 ELSE 0 END,
          public_url=CASE WHEN $5 THEN $6 ELSE public_url END,
          ci_history_days=coalesce($7,ci_history_days) WHERE id=$1`,
        [id,name,smartCommits,apiToken!==undefined || webhookSecret!==undefined ||
          smartCommits!==undefined && smartCommits!==current.smartCommits || publicUrl!==undefined,
          publicUrl!==undefined,publicUrl ? vcsBaseUrl(publicUrl) : null,ciHistoryDays],
      );
      if (apiToken) await this.secrets.put(client,secretRef('api',id),apiToken);
      if (apiToken===null) await this.secrets.remove(client,secretRef('api',id));
      if (apiToken!==undefined) await client.query('DELETE FROM vcs_provider_backoff WHERE connection_id=$1',[id]);
      if (webhookSecret) await this.secrets.put(client,secretRef('webhook',id),webhookSecret);
      if (ciHistoryDays && ciHistoryDays!==current.ciHistoryDays) await queueVcsJob(client,id,'sync');
      return this.get(id,client);
    });
  }

  async delete(id:string) {
    return this.db.transaction(async ({client}) => {
      const {rowCount} = await client.query('DELETE FROM vcs_connections WHERE id=$1 AND jira_publisher_id IS NULL',[id]);
      if (!rowCount) throw missingConnection();
      await this.secrets.remove(client,secretRef('api',id));
      await this.secrets.remove(client,secretRef('webhook',id));
    });
  }

  async repositories(id:string, page:Page) {
    if (!await this.config(id)) throw missingConnection();
    return queryPage<VcsRepositorySummary>(this.db,{sql:repositorySql,values:[id]},page,
      {keys:[{column:'path'}],id:{column:'id'}});
  }

  async deliveries(id:string, page:Page) {
    if (!await this.config(id)) throw missingConnection();
    return queryPage<VcsDeliverySummary>(this.db,{
      sql:`SELECT id,delivery_key AS "deliveryKey",received_at AS "receivedAt",status,error
        FROM vcs_deliveries WHERE connection_id=$1`,values:[id],
    },page,{keys:[{column:'receivedAt',direction:'desc'}],id:{column:'id',direction:'desc'}});
  }

  async map(id:string, repositoryId:string, input:unknown) {
    const {projectIds} = parse(vcsProjectMappingSchema,input);
    const projects = [...new Set(projectIds.map(project => project.toLowerCase()))].sort();
    return this.db.transaction(async ({client}) => {
      if (!await this.config(id,client,true)) throw missingConnection();
      const repo = await client.query('SELECT 1 FROM vcs_repositories WHERE connection_id=$1 AND id=$2 FOR UPDATE',[id,repositoryId]);
      if (!repo.rowCount) throw missingRepository();
      const selected = await client.query(
        'SELECT id FROM projects WHERE id=ANY($1::uuid[]) ORDER BY id FOR KEY SHARE',[projects],
      );
      if (selected.rowCount !== projects.length) throw new ApiError(404,'NOT_FOUND','Taskcup project not found');
      const removed = await client.query('DELETE FROM vcs_repository_projects WHERE repository_id=$1 AND NOT project_id=ANY($2::uuid[])',[repositoryId,projects]);
      await client.query(
        `DELETE FROM vcs_issue_links l USING vcs_items i
           WHERE l.item_id=i.id AND i.repository_id=$1 AND NOT l.matched_project_id=ANY($2::uuid[])`,[repositoryId,projects],
      );
      const added = await client.query(
        'INSERT INTO vcs_repository_projects SELECT $1,unnest($2::uuid[]) ON CONFLICT DO NOTHING',[repositoryId,projects],
      );
      if (added.rowCount || removed.rowCount)
        await client.query('UPDATE vcs_repositories SET ci_synced_at=NULL,ci_mapping_version=ci_mapping_version+1 WHERE id=$1',[repositoryId]);
      const {rows:[updated]} = await client.query<VcsRepositorySummary>(repositorySql+' AND r.id=$2',[id,repositoryId]);
      return updated!;
    });
  }
}
