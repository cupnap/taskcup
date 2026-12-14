import {Inject,Injectable,Logger,type OnApplicationBootstrap,type OnModuleDestroy} from '@nestjs/common';
import {Database} from '../../core';
import {BackgroundPoll} from '../../core/background-poll';
import {Retention} from '../../core/retention';
import {ChatBot,taskcupIssueKey} from './bot';
import {ChatDirectory,type ChatInstallationRecord,type ChatOrigin} from './directory';
import {providerLocale} from './locale';
import {type SlackLinkEvent,slackButton,slackSection} from './slack-protocol';
import {ChatSlackProvider} from './slack-provider';
import {ChatRateDeferredError,ChatRateLimitError} from './transport';

type Job={id:string;installationId:string;attempts:number;payload:SlackLinkEvent};
const attemptsMax=6;

@Injectable()
export class ChatSlackUnfurls implements OnApplicationBootstrap,OnModuleDestroy {
  private readonly logger=new Logger(ChatSlackUnfurls.name);
  private readonly stop=new AbortController();
  private readonly poll:BackgroundPoll;
  private worked=false;

  constructor(@Inject(Database) private readonly db:Database,@Inject(ChatDirectory) private readonly directory:ChatDirectory,
    @Inject(ChatBot) private readonly bot:ChatBot,@Inject(ChatSlackProvider) private readonly slack:ChatSlackProvider) {
    this.poll = new BackgroundPoll(() => this.tick(), {
      idle:{initialMs:500,maxMs:3000},
      onError:() => {
        this.logger.warn('Could not process Slack link preview');
        return 1000;
      },
    });
  }

  async enqueue(app:ChatInstallationRecord,eventId:string,event:SlackLinkEvent) {
    const links=event.links.filter(({url})=>{
      if (!taskcupIssueKey(url)) return false;
      const parsed=new URL(url);
      return !parsed.hash&&!parsed.search;
    }).slice(0,10);
    if (!links.length || (event.channel==='COMPOSER'&&(!event.unfurl_id||event.source!=='composer'))) return;
    const payload={channel:event.channel,user:event.user,links,message_ts:event.message_ts,unfurl_id:event.unfurl_id,
      source:event.source,is_bot_user_member:event.is_bot_user_member,user_locale:providerLocale(event.user_locale)};
    const {rowCount} = await this.db.pool.query(`INSERT INTO chat_slack_unfurls(installation_id,event_id,payload)
      SELECT id,$2,$3 FROM chat_installations
      WHERE id=$1 AND tenant_id IS NOT NULL AND provider='slack' AND disabled_at IS NULL AND slack_revision=$4 FOR SHARE
      ON CONFLICT(installation_id,event_id) DO NOTHING`,[app.id,eventId,JSON.stringify(payload),app.slackRevision]);
    if (rowCount) this.poll.wake();
  }

  onApplicationBootstrap() {
    this.poll.start(250);
  }

  async onModuleDestroy() {
    this.stop.abort();
    await this.poll.stop();
  }

  private async tick() {
    if (!this.worked) {
      const {rows:[next]} = await this.db.pool.query<{waitMs:number}>(`
        SELECT ceil((extract(epoch FROM available_at)-extract(epoch FROM statement_timestamp()))*1000)::float8 AS "waitMs"
        FROM chat_slack_unfurls WHERE state='queued' ORDER BY available_at,id LIMIT 1`);
      if (!next) return 'idle' as const;
      if (next.waitMs>0) return {idleUntil:next.waitMs};
    }
    this.worked = false;
    this.worked = await this.pump();
    return this.worked ? 10 : 500;
  }

  private async pump() {
    const {rows:[job]}=await this.db.pool.query<Job>(`
      WITH ready AS (
        SELECT id FROM chat_slack_unfurls WHERE state='queued' AND available_at<=statement_timestamp()
        ORDER BY available_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
      ) UPDATE chat_slack_unfurls j SET
        available_at=statement_timestamp()+interval '1 minute',
        attempts=j.attempts+1
      FROM ready WHERE j.id=ready.id RETURNING j.id,j.installation_id AS "installationId",j.attempts,j.payload`);
    if (!job) return false;
    if (job.attempts>attemptsMax) {
      await this.finish(job,'failed');
      return true;
    }
    try {
      const sent=await this.deliver(job);
      await this.finish(job,sent?'sent':'skipped');
    } catch (error) {
      if (this.stop.signal.aborted) return true;
      if (error instanceof ChatRateDeferredError) await this.finish(job,'queued',error.retryAfter,true);
      else if (job.attempts>=attemptsMax) await this.finish(job,'failed');
      else await this.finish(job,'queued',Math.max(2**job.attempts,error instanceof ChatRateLimitError?error.retryAfter:0));
    }
    return true;
  }

  private async deliver(job:Job) {
    const {payload:event}=job;
    const app=await this.directory.installation(job.installationId);
    if (app.provider!=='slack'||!app.connected) return false;
    // Slack composer previews become shared when sent. Trust a private destination only when
    // linking verified it as the bot's own 1:1 conversation for this exact Slack user.
    const personal=event.source!=='composer'&&event.channel!=='COMPOSER'&&event.is_bot_user_member!==false&&
      !!(await this.db.pool.query(`SELECT 1 FROM chat_links l JOIN chat_conversations c ON c.id=l.conversation_id
        WHERE c.installation_id=$1 AND c.external_id=$2 AND c.external_user=$3 AND l.external_user=$3`,
      [app.id,event.channel,event.user])).rowCount;
    const origin:ChatOrigin={installationId:app.id,externalId:event.channel,externalUser:event.user,personal,
      language:providerLocale(event.user_locale)};
    if (!personal) origin.language=await this.directory.language(origin);
    const cards:Record<string,{blocks:unknown[]}>=Object.create(null);
    for (const {url} of event.links) {
      const reply=await this.bot.preview(origin,url);
      if (!reply) continue;
      const section=slackSection(reply.text);
      cards[url]={blocks:[reply.issue?{...section,accessory:slackButton(reply.issue.url)}:section]};
    }
    if (!Object.keys(cards).length || !(await this.db.pool.query(`
      SELECT 1 FROM chat_slack_unfurls WHERE id=$1 AND attempts=$2 AND state='queued'`,[job.id,job.attempts])).rowCount) return false;
    await this.slack.unfurl(app,event,cards,AbortSignal.any([this.stop.signal,AbortSignal.timeout(8000)]));
    return true;
  }

  private async finish(job:Job,state:'queued'|'sent'|'skipped'|'failed',delay=0,unattempted=false) {
    await this.db.pool.query(`UPDATE chat_slack_unfurls
      SET state=$3,available_at=statement_timestamp()+$4*interval '1 second',attempts=attempts-$5,
          payload=CASE WHEN $3='queued' THEN payload ELSE '{}'::jsonb END
      WHERE id=$1 AND attempts=$2 AND state='queued'`,[job.id,job.attempts,state,delay,unattempted?1:0]);
  }
}

@Injectable()
export class ChatSlackUnfurlRetention extends Retention {
  constructor(@Inject(Database) private readonly db:Database) { super(); }

  async purge() {
    const result=await this.db.pool.query(`
      WITH expired AS (
        SELECT id FROM chat_slack_unfurls WHERE created_at<statement_timestamp()-interval '7 days'
        ORDER BY created_at,id LIMIT 1000 FOR UPDATE SKIP LOCKED
      ) DELETE FROM chat_slack_unfurls j USING expired e WHERE j.id=e.id`);
    return result.rowCount;
  }
}
