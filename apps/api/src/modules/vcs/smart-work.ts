import { reconcileNativeCommits } from './ci-store';
import {siteOutbound} from '../../core/outbound';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { createWorklogSchema, emailSchema, type Actor, type AppLocale } from '@taskcup/shared';
import { AccessService, ApiError, Database, parse } from '../../core';
import { withSchedulerLeaseCleanup } from '../../core/scheduler-fence';
import { IssueActivity, IssueReader, IssueTransitions } from '../issues';
import { verifiedMailActor } from '../mail';
import { Worklogs } from '../worklog';
import { VcsConnections } from './connections';
import { saveItems } from './items';
import { commitSchema, providerLink } from './payload';
import { adapterFor, type Repository } from './provider';
import { createProviderApi, ProviderFailure, retryAtParams, retryAtSql, retryNoSooner } from './provider-api';
import { indexedCommands, resolveSmartCommits, smartCommitInputs, type SmartAction, type SmartCommit, type SmartPayload } from './smart-commands';
import {smartCommitRequiredFields} from './smart-locales';
import type { PoolClient } from 'pg';

type Job = {
  delivery_id:string; repository_id:string; credential_version:number; payload:SmartPayload;
  lease:string; attempts:number; exhausted:boolean; connection_id:string; received_at:string;
};
const revoked = Error('Authorization to run the commit message command was revoked');
const capacity = 4;
const maxAttempts = 5;
const maxRangePages = 50;
const maxRangeCommits = 1000;
const incomplete = 'VCS_COMMITS_INCOMPLETE';
const legacyTimeNotice = 'VCS_SMART_TIME_UNSUPPORTED';

@Injectable()
export class VcsSmartWork {
  readonly running = new Set<Promise<void>>();

  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(VcsConnections) private readonly connections:VcsConnections,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(IssueReader) private readonly issues:IssueReader,
    @Inject(IssueActivity) private readonly comments:IssueActivity,
    @Inject(IssueTransitions) private readonly transitions:IssueTransitions,
    @Inject(Worklogs) private readonly worklogs:Worklogs,
  ) {}

  async poll(signal:AbortSignal,shutdown:AbortSignal,onComplete:()=>void) {
    while (!signal.aborted && this.running.size<capacity) {
      const job = await this.claim();
      if (!job) return;
      const run = this.tick(job,signal,shutdown).catch(() => {
        if (!signal.aborted) Logger.warn('Could not update Git webhook work','Git');
      }).finally(() => {
        this.running.delete(run);
        onComplete();
      });
      this.running.add(run);
    }
  }

  private claim() {
    return this.db.transaction(async ({client}) => {
      const {rows:[connection]} = await client.query<{id:string}>(
        `SELECT c.id FROM vcs_connections c JOIN LATERAL (
           SELECT min(w.available_at) AS due FROM vcs_smart_work w
           WHERE w.connection_id=c.id AND w.available_at<=statement_timestamp()
         ) next ON next.due IS NOT NULL
         WHERE NOT EXISTS (
           SELECT 1 FROM vcs_provider_backoff b WHERE b.connection_id=c.id AND b.until_at>statement_timestamp()
         ) AND NOT EXISTS (
           SELECT 1 FROM vcs_smart_work w WHERE w.connection_id=c.id AND w.lease IS NOT NULL AND w.available_at>statement_timestamp()
         ) AND NOT EXISTS (
           SELECT 1 FROM vcs_jobs j WHERE j.connection_id=c.id AND j.status='running' AND j.next_at>statement_timestamp()
         ) ORDER BY next.due,c.id LIMIT 1 FOR UPDATE OF c SKIP LOCKED`,
      );
      if (!connection) return;
      const {rows:[job]} = await client.query<Job>(
        `WITH next AS (
           SELECT w.delivery_id,(w.lease IS NOT NULL AND w.attempts >= $2) AS exhausted FROM vcs_smart_work w
           WHERE w.connection_id=$1 AND w.available_at<=statement_timestamp()
             AND NOT EXISTS (
               SELECT 1 FROM vcs_smart_work active WHERE active.connection_id=$1 AND active.lease IS NOT NULL
                 AND active.available_at>statement_timestamp()
             ) AND NOT EXISTS (
               SELECT 1 FROM vcs_jobs j WHERE j.connection_id=$1 AND j.status='running' AND j.next_at>statement_timestamp()
             )
           ORDER BY w.available_at,w.delivery_id LIMIT 1 FOR UPDATE OF w SKIP LOCKED
         )
         UPDATE vcs_smart_work w SET lease=gen_random_uuid(),
           attempts=CASE WHEN next.exhausted THEN w.attempts ELSE w.attempts+1 END,
           available_at=clock_timestamp()+interval '2 minutes'
         FROM next JOIN vcs_deliveries d ON d.id=next.delivery_id
         WHERE w.delivery_id=next.delivery_id RETURNING w.*,next.exhausted,d.received_at::text AS received_at`,
        [connection.id,maxAttempts],
      );
      return job;
    });
  }

  private async tick(job:Job, signal:AbortSignal, shutdown:AbortSignal) {
    try {
      if (job.exhausted) throw new ProviderFailure('VCS_INTERRUPTED');
      const notice = await this.apply(job,signal);
      await this.finish(job,notice);
    } catch (error) {
      if (signal.aborted) {
        if (shutdown.aborted && signal.reason===shutdown.reason && !job.exhausted)
          await withSchedulerLeaseCleanup(() => this.db.transaction(({client}) => client.query(
            `UPDATE vcs_smart_work SET lease=NULL,attempts=attempts-1,available_at=clock_timestamp()
             WHERE delivery_id=$1 AND lease=$2`,[job.delivery_id,job.lease],
          )));
        return;
      }
      if (error===revoked) {
        await this.finish(job,job.payload.ranges?.length ? incomplete : undefined);
        return;
      }
      const failure = error instanceof ProviderFailure ? error : new ProviderFailure('VCS_SMART_RETRY',true);
      const retry = failure.retry && (job.attempts<maxAttempts || failure.code==='VCS_RATE_LIMIT');
      const next = retryNoSooner(Math.min(60000,1000*2**job.attempts),failure.retryAt);
      if (failure.code==='VCS_UNAVAILABLE') await this.connections.deferProvider(job.connection_id,job.credential_version,next);
      if (!retry) {
        await this.finish(job,job.payload.ranges?.length ? incomplete : 'VCS_SMART_FAILED');
        return;
      }
      await this.db.transaction(({client}) => client.query(
        `UPDATE vcs_smart_work SET lease=NULL,available_at=${retryAtSql(3,4)} WHERE delivery_id=$1 AND lease=$2`,
        [job.delivery_id,job.lease,...retryAtParams(next)],
      ));
    }
  }

  private async apply(job:Job, signal:AbortSignal) {
    const config = await this.connections.config(job.connection_id);
    if (config?.version!==job.credential_version) throw revoked;
    const {pusher,ranges} = job.payload;
    const needsLookup = !job.payload.format || config.provider==='gitlab' && !pusher?.email;
    const adapter = adapterFor(config.provider);
    const token = ranges?.length || needsLookup ? await this.connections.apiToken(config.id) : null;
    const api = adapter && token ? createProviderApi(siteOutbound(this.db.pool),config.baseUrl,adapter,token,signal,async () => {
      await this.connections.checkBackoff(config.id);
      await this.db.transaction(async ({client}) => this.renew(job,client));
    },until => this.connections.deferProvider(config.id,config.version,until)) : undefined;

    let identity:Promise<string|null> | undefined;
    const lookup = async () => {
      if (!adapter?.pusherEmail || !api || !pusher) return null;
      const address = emailSchema.safeParse(await adapter.pusherEmail(api,pusher));
      return address.success ? address.data : null;
    };
    const eligible = async <T extends {email:string}>(commits:readonly T[]) => {
      if (!config.smartCommits || !pusher || !commits.length) return [];
      if (!needsLookup) return commits;
      const verifiedEmail = await (identity ??= lookup());
      return commits.filter(commit=>commit.email===verifiedEmail);
    };
    let ignoredTime = false;
    const applyCommands = async (commits:readonly SmartCommit[]) => {
      for (const commit of commits) {
        ignoredTime ||= !!commit.ignoredTime;
        for (const {index,command} of indexedCommands(commit,job.payload.format)) {
          signal.throwIfAborted();
          try {
            await this.runCommand(job,commit,index,command);
          } catch (error) {
            // The domain transaction has rolled back before skipping rejected commands.
            if (!(error instanceof ApiError) || ![400,403,404,409,422].includes(error.getStatus())) throw error;
          }
        }
      }
    };
    const applyInputs = async (inputs:NonNullable<SmartPayload['inputs']>) => {
      const allowed = await eligible(inputs);
      await applyCommands(await resolveSmartCommits(this.db.pool,this.access,job.repository_id,allowed));
    };
    await applyCommands(await eligible(job.payload.commits));
    if (job.payload.inputs) await applyInputs(job.payload.inputs);
    if (ranges?.length) {
      if (!adapter?.commits || !api) return incomplete;
      const {rows:[repository]} = await this.db.pool.query<Repository>(
        'SELECT external_id AS "externalId",name,path,url FROM vcs_repositories WHERE id=$1',[job.repository_id],
      );
      if (!repository) throw revoked;
      let remaining = maxRangeCommits, pages = 0;
      for (const range of ranges) {
        for await (const page of adapter.commits(api,repository,range)) {
          if (++pages>maxRangePages) return incomplete;
          const commits = page.slice(0,remaining).map(raw => {
            const item = commitSchema.parse(raw);
            return {...item,url:providerLink(config,item.url)};
          });
          await this.db.transaction(async tx => {
            const {client} = tx;
            await this.renew(job,client);
            if (!(await client.query('SELECT id FROM vcs_repositories WHERE id=$1 FOR UPDATE',[job.repository_id])).rowCount)
              throw revoked;
            await saveItems(client,job.repository_id,commits,job.received_at,tx);
            await reconcileNativeCommits(tx,this.access,job.repository_id,commits.map(commit=>commit.sha.toLowerCase()));
          });
          if (pusher && config.smartCommits) await applyInputs(smartCommitInputs(config.provider,pusher,commits));
          remaining -= commits.length;
          if (page.length>commits.length) return incomplete;
        }
      }
    }
    return ignoredTime ? legacyTimeNotice : undefined;
  }

  private async renew(job:Job,client:PoolClient) {
    const config = await this.connections.config(job.connection_id,client,true);
    if (config?.version!==job.credential_version) throw revoked;
    const updated = await client.query(
      "UPDATE vcs_smart_work SET available_at=clock_timestamp()+interval '2 minutes' WHERE delivery_id=$1 AND lease=$2",
      [job.delivery_id,job.lease],
    );
    if (!updated.rowCount) throw revoked;
  }

  private async runCommand(job:Job, commit:SmartCommit, index:number, command:SmartAction) {
    await this.db.transaction(async ({client}) => {
      await this.renew(job,client);
      if (!(await client.query('SELECT 1 FROM vcs_repositories WHERE id=$1 FOR SHARE',[job.repository_id])).rowCount)
        throw revoked;
      const actor = await verifiedMailActor(client,commit.email);
      if (!actor) return;

      if (command.kind!=='time' && !(await this.claimAction(client,job.repository_id,commit.sha,index))) return;
      const issue = await this.issues.find(actor,{key:command.key},client);
      if (!(await client.query(
        'SELECT 1 FROM vcs_repository_projects WHERE repository_id=$1 AND project_id=$2',
        [job.repository_id,issue.projectId],
      )).rowCount) return;

      if (command.kind==='time') {
        await this.access.lockPermissionChanges(client,'shared');
        await this.access.lockProjectArchive(client,issue.projectId);
        const current = await this.issues.find(actor,{id:issue.id},client,true);
        if (current.key!==issue.key || current.projectId!==issue.projectId) return;
        if (!(await this.claimTime(client,job.repository_id,issue.id,commit.sha.toLowerCase(),index))) return;
        await this.worklogs.add(actor,{id:issue.id},parse(createWorklogSchema,{
          seconds:command.duration,comment:command.comment,
          startedAt:commit.at ?? new Date(job.received_at).toISOString(),
        }));
        return;
      }

      const scope = {projectId:issue.projectId,issueId:issue.id};
      let body = command.value;
      if (command.kind==='transition') {
        const status = await this.transitions.transitionNamed(issue,command.value,actor);
        if (status==='required_fields') body = await this.requiredFieldsNote(actor,command.value,client);
        else if (status==='applied' && command.note) body = command.note;
        else return;
      }
      if (!await this.access.can(actor,'issue.comment',scope,client,'write')) return;
      const current = await this.issues.find(actor,{id:issue.id},client,true);
      if (current.key!==issue.key || current.projectId!==issue.projectId) return;
      await this.comments.addComment(actor,{id:issue.id},{body});
    });
  }

  private async claimAction(client:PoolClient,repositoryId:string,sha:string,index:number) {
    // The oldest comment and transition parser used positive slots.
    const {rowCount} = await client.query(
      `INSERT INTO vcs_smart_actions(repository_id,sha,command_index)
       SELECT $1,$2,$3 WHERE $3>=0 OR NOT EXISTS (
         SELECT 1 FROM vcs_smart_actions a WHERE a.repository_id=$1 AND a.sha=$2 AND a.command_index>=0
       ) ON CONFLICT DO NOTHING`,
      [repositoryId,sha,index],
    );
    return Boolean(rowCount);
  }

  private async claimTime(client:PoolClient,repositoryId:string,issueId:string,sha:string,index:number) {
    // One commit can deliberately log time more than once on an issue. Store
    // its applied slots together by issue ID and SHA across all repositories.
    // A failed worklog rolls back its slot together with the domain change.
    const {rows:[claim]} = await client.query<{apply:boolean}>(
      `WITH claimed AS (
        INSERT INTO vcs_smart_time_commits AS ledger(issue_id,sha,command_slots) VALUES($1,$2,ARRAY[$3::int])
        ON CONFLICT(issue_id,sha) DO UPDATE SET command_slots=array_append(ledger.command_slots,$3)
        WHERE NOT ($3=ANY(ledger.command_slots))
        RETURNING 1
      )
      SELECT NOT EXISTS (
        SELECT 1 FROM vcs_smart_actions a WHERE a.sha=$2 AND a.command_index=$3 AND (
          a.repository_id=$4 OR EXISTS (
            SELECT 1 FROM vcs_items i JOIN vcs_issue_links l ON l.item_id=i.id
            WHERE i.repository_id=a.repository_id AND i.kind='commit' AND i.external_id=a.sha AND l.issue_id=$1
          )
        )
      ) AS apply FROM claimed`,
      [issueId,sha,index,repositoryId],
    );
    return claim?.apply ?? false;
  }

  private async requiredFieldsNote(actor:Actor, transition:string, client:Pick<Database['pool'],'query'>) {
    const {rows:[user]} = await client.query<{language:AppLocale}>(
      "SELECT localization_user_language(coalesce(language_preference,language),language_inherited) AS language FROM users WHERE id=$1", [actor.id]);
    return smartCommitRequiredFields(user?.language ?? actor.language ?? 'en', transition);
  }

  private async finish(job:Job, failure?:string) {
    await this.db.transaction(async ({client}) => {
      const result = await client.query('DELETE FROM vcs_smart_work WHERE delivery_id=$1 AND lease=$2',[job.delivery_id,job.lease]);
      if (failure && result.rowCount)
        await client.query('UPDATE vcs_deliveries SET error=$2 WHERE id=$1',[job.delivery_id,failure]);
    });
  }
}
