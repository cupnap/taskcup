import {Controller,Delete,Get,Header,HttpCode,Inject,Injectable,Patch,Post,Req,type OnModuleInit} from '@nestjs/common';
import {taskcupPipeline,
  idSchema,issueKeySchema,pageSchema,zoomMeetingDetailsSchema,zoomMeetingInputSchema,zoomMeetingSchema,zoomRescheduleInputSchema,
  type Actor,type ZoomMeeting,type ZoomMeetingDetails,type ZoomMeetingInput,
} from '@taskcup/shared';
import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {AccessService,ApiError,Database,parse,Require,UnscopedParams,type ActorRequest,type Transaction} from '../../core';
import {ApiAdditionalResponse,ApiBody,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {queryPage} from '../../core/pagination';
import {admittedAccount} from '../../core/selectable-people';
import {requireLiveMutationToken} from '../../core/token-admission';
import {EcosystemJobs,type EcosystemJob} from '../ecosystem-jobs';
import {IssueReader,IssueScopeErrors,recordIssueChanges,registerIssueExtension} from '../issues';
import {SecretStore} from '../secrets';
import {ZoomCredentialRejected,ZoomProvider,ZoomRateLimited,ZoomRejected} from './zoom-provider';
import {manageZoom,noIncidentQuery,ZoomConfiguration,zoomConflict,zoomSecret} from './zoom-settings';
import {ZoomAuthorization} from './zoom-authorization';

const createKind='incidents.zoom.create';
const cancelKind='incidents.zoom.cancel';
const rescheduleKind='incidents.zoom.reschedule';
const recordingKind='incidents.zoom.recording';
const versionQuery=z.object({version:taskcupPipeline(taskcupPipeline(z.string().regex(/^[1-9][0-9]{0,9}$/).transform(Number))
  .pipe(zoomMeetingSchema.shape.version))}).strict();
const versionBody=zoomMeetingSchema.pick({version:true}).strict();
const columns=`id,issue_id AS "issueId",project_id AS "projectId",state,topic,starts_at AS "requestedStartsAt",
  coalesce(confirmed_at,starts_at) AS "startsAt",duration,version,
  remote_id AS "remoteId",join_url AS "joinUrl",post_started AS "postStarted",
  pending_starts_at AS "pendingStartsAt",recording_url AS "recordingUrl",recording_pending AS "recordingPending",
  user_hosted AS "userHosted",created_at AS created,
  actor_id AS "actorId",token_id AS "tokenId",token_oauth_client_id AS "oauthClientId",
  cancellation_actor_id AS "cancellationActorId",cancellation_token_id AS "cancellationTokenId",
  cancellation_oauth_client_id AS "cancellationOauthClientId"`;
type Stored=Omit<ZoomMeeting,'startsAt'|'canCancel'|'canReschedule'|'canLoadRecording'> & {
  issueId:string;projectId:string;requestedStartsAt:Date;startsAt:Date;remoteId:string|null;postStarted:boolean;
  pendingStartsAt:Date|null;userHosted:boolean;created:Date;
  actorId:string|null;tokenId:string|null;oauthClientId:string|null;
  cancellationActorId:string|null;cancellationTokenId:string|null;cancellationOauthClientId:string|null;
};

registerIssueExtension({key:'zoomMeeting',history:{labelKey:'incidents.zoom.scheduledAt'}});

function ended(row:Stored) {return !!row.remoteId && +row.startsAt+row.duration*60_000<=Date.now();}
function cancellable(row:Stored) {
  return row.state==='uncertain'||row.state==='queued'||
    !ended(row)&&(row.state==='scheduled'||(row.state==='failed'&&!!row.remoteId));
}
function view(row:Stored,manage:boolean,actorId:string):ZoomMeeting {
  const canManage=manage&&(!row.userHosted || row.actorId===actorId);
  const state=ended(row)&&(row.state==='scheduled'||row.state==='failed')?'expired':row.state;
  return {id:row.id,topic:row.topic,startsAt:row.startsAt.toISOString(),duration:row.duration,version:row.version,state,
    joinUrl:state==='scheduled'||state==='failed'||state==='rescheduling'?row.joinUrl:null,canCancel:canManage&&cancellable(row),
    canReschedule:canManage&&state==='scheduled',recordingUrl:row.recordingUrl,recordingPending:row.recordingPending,
    canLoadRecording:canManage&&state==='expired'&&!row.recordingUrl&&!row.recordingPending};
}
const unavailable=()=>new ApiError(404,'NOT_FOUND','Resource not found');

@Injectable()
export class ZoomMeetings implements OnModuleInit {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(IssueReader) private readonly issues:IssueReader,
    @Inject(ZoomConfiguration) private readonly settings:ZoomConfiguration,
    @Inject(SecretStore) private readonly secrets:SecretStore,
    @Inject(EcosystemJobs) private readonly jobs:EcosystemJobs,
    @Inject(ZoomProvider) private readonly provider:ZoomProvider,
    @Inject(ZoomAuthorization) private readonly authorization:ZoomAuthorization,
  ) {}

  onModuleInit() {
    this.jobs.register(createKind,(job,signal)=>this.run(job,signal,false));
    this.jobs.register(cancelKind,(job,signal)=>this.run(job,signal,true));
    this.jobs.register(rescheduleKind,(job,signal)=>this.change(job,signal,false));
    this.jobs.register(recordingKind,(job,signal)=>this.change(job,signal,true));
  }

  async details(actor:Actor,key:string,page:{limit:number;cursor?:string}):Promise<ZoomMeetingDetails> {
    const issue=await this.issues.find(actor,{key});
    const [settings,result,manage]=await Promise.all([
      this.settings.read(issue.projectId),
      queryPage<Stored>(this.db,{
        sql:`SELECT ${columns} FROM incident_zoom_meetings WHERE issue_id=$1`,
        values:[issue.id],cursorContext:'zoom.meetings:'+issue.id,tupleCursor:true,
      },page,{keys:[{column:'created',direction:'desc'}],id:{column:'id',direction:'desc'}}),
      this.access.can(actor,manageZoom,{projectId:issue.projectId,issueId:issue.id},this.db.pool,'write'),
    ]);
    const enabled=!!settings?.enabled && settings.credentialConfigured;
    const authorization=manage&&enabled?await this.authorization.status(this.db.pool,issue.projectId,actor.id,settings):null;
    const meetings=result.items.map(row=>view(row,manage,actor.id));
    return {enabled,meeting:meetings[0]??null,meetings,nextCursor:result.nextCursor,authorization,
      canSchedule:manage&&enabled&&(authorization===null||authorization==='connected')};
  }

  schedule(actor:Actor,key:string,data:ZoomMeetingInput) {
    return this.db.transaction(async tx=>{
      const {client}=tx;
      const issue=await this.lockIssue(tx,actor,key);
      const {projectId,id:issueId}=issue;
      const settings=await this.settings.read(projectId,client,true);
      const {rows:[previous]}=await client.query<Stored>(
        `SELECT ${columns} FROM incident_zoom_meetings WHERE issue_id=$1 AND request_id=$2`,
      [issueId,data.requestId]);
      if (previous) {
        if (previous.topic!==data.topic || +previous.requestedStartsAt!==Date.parse(data.startsAt) || previous.duration!==data.duration)
          throw zoomConflict();
        return view(previous,true,actor.id);
      }
      if (!settings?.enabled || !settings.credentialConfigured)
        throw new ApiError(409,'ZOOM_NOT_CONFIGURED','Zoom scheduling is disabled in this project');
      if (settings.authorizationMode==='user' &&
          await this.authorization.status(client,projectId,actor.id,settings)!=='connected')
        throw new ApiError(409,'ZOOM_AUTH_REQUIRED','Connect your Zoom account before scheduling');
      if (Date.parse(data.startsAt)<=Date.now()) throw new ApiError(400,'INVALID_INPUT','Choose a future meeting time');
      const {rows:[created]}=await client.query<Stored>(`
        INSERT INTO incident_zoom_meetings(id,issue_id,project_id,request_id,actor_id,token_id,token_oauth_client_id,
          topic,starts_at,duration,state,user_hosted)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'queued',$11) ON CONFLICT DO NOTHING RETURNING ${columns}`,
      [randomUUID(),issueId,projectId,data.requestId,actor.id,actor.token?.id??null,actor.token?.oauthClientId??null,
        data.topic,data.startsAt,data.duration,settings.authorizationMode==='user']);
      if (!created) throw zoomConflict();
      await this.jobs.enqueue(tx,projectId,createKind,created.id,data.requestId);
      this.publish(tx,created,'queued');
      return view(created,true,actor.id);
    });
  }

  cancel(actor:Actor,key:string,id:string,version:number) {
    return this.db.transaction(async tx=>{
      const issue=await this.lockIssue(tx,actor,key);
      const {rows:[row]}=await tx.client.query<Stored>(`SELECT ${columns} FROM incident_zoom_meetings
        WHERE id=$1 AND issue_id=$2 FOR UPDATE`,[id,issue.id]);
      if (!row || row.userHosted&&row.actorId!==actor.id) throw unavailable();
      if (row.version!==version || !cancellable(row)) throw zoomConflict();
      const requested=row.postStarted || !!row.remoteId;
      const next=requested?'cancelling':'cancelled';
      const {rows:[updated]}=await tx.client.query<Stored>(`
        UPDATE incident_zoom_meetings SET state=$2,version=version+1,cancellation_actor_id=$3,cancellation_token_id=$4,
          cancellation_oauth_client_id=$5 WHERE id=$1 RETURNING ${columns}`,
      [row.id,next,actor.id,actor.token?.id??null,actor.token?.oauthClientId??null]);
      if (requested) await this.jobs.enqueue(tx,row.projectId,cancelKind,row.id,randomUUID());
      this.publish(tx,row,next);
      return view(updated!,true,actor.id);
    });
  }

  mutate(actor:Actor,key:string,id:string,version:number,startsAt?:string) {
    return this.db.transaction(async tx=>{
      const {client}=tx;
      const issue=await this.lockIssue(tx,actor,key);
      const {rows:[row]}=await client.query<Stored>(`SELECT ${columns} FROM incident_zoom_meetings
        WHERE id=$1 AND issue_id=$2 FOR UPDATE`,[id,issue.id]);
      if (!row || row.userHosted&&row.actorId!==actor.id) throw unavailable();
      if (row.version!==version || !row.remoteId) throw zoomConflict();
      if (startsAt && Date.parse(startsAt)<=Date.now()) throw new ApiError(400,'INVALID_INPUT','Choose a future meeting time');
      const reschedule=startsAt!==undefined;
      const model=view(row,true,actor.id);
      if (reschedule?!model.canReschedule:!model.canLoadRecording) throw zoomConflict();
      const {rows:[updated]}=await client.query<Stored>(`UPDATE incident_zoom_meetings SET
        state=CASE WHEN $2 THEN 'rescheduling' ELSE state END,pending_starts_at=$3,recording_pending=NOT $2,
        cancellation_actor_id=$4,cancellation_token_id=$5,cancellation_oauth_client_id=$6,version=version+1
        WHERE id=$1 RETURNING ${columns}`,[id,reschedule,startsAt??null,actor.id,actor.token?.id??null,
        actor.token?.oauthClientId??null]);
      await this.jobs.enqueue(tx,row.projectId,reschedule?rescheduleKind:recordingKind,id,randomUUID());
      this.publish(tx,updated!,updated!.state);
      return view(updated!,true,actor.id);
    });
  }

  private async lockIssue({client}:Transaction,actor:Actor,key:string) {
    await this.access.lockPermissionChanges(client,'shared');
    const issue=await this.issues.find(actor,{key},client,true);
    if (issue.archived) throw unavailable();
    await this.access.requireProject(actor,manageZoom,issue.projectId,client,issue.id,'write');
    await client.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,0))',['zoom.settings:'+issue.projectId]);
    await requireLiveMutationToken(client,actor,issue.projectId);
    return issue;
  }

  private async authorize(client:PoolClient,row:Stored,cancelling:boolean) {
    const id=cancelling?row.cancellationActorId:row.actorId;
    const tokenId=cancelling?row.cancellationTokenId:row.tokenId;
    const oauthClientId=cancelling?row.cancellationOauthClientId:row.oauthClientId;
    const {rows:[issue]}=await client.query<{project_id:string}>('SELECT project_id FROM issues WHERE id=$1',[row.issueId]);
    if (!issue) return false;
    const scope={projectId:issue.project_id,issueId:row.issueId};
    const {rows:[account]}=await client.query<{id:string;sysadmin:boolean;service_account:boolean}>(`
      SELECT u.id,u.sysadmin,u.service_account FROM users u WHERE u.id=$1 AND ${admittedAccount('u')} FOR SHARE`,[id]);
    if (!account) return false;
    const actor:Actor={id:account.id,sysadmin:account.sysadmin,sessionId:'',...(tokenId&&{
      token:{id:tokenId,scopes:['write'],serviceAccount:account.service_account,oauthClientId:oauthClientId??undefined},
    })};
    try {
      await requireLiveMutationToken(client,actor,issue.project_id);
      return await this.access.can(actor,manageZoom,scope,client,'write');
    } catch (error) {
      if (error instanceof ApiError && error.getStatus()===401) return false;
      throw error;
    }
  }

  private async initial({subjectId,projectId}:EcosystemJob,cancelling:boolean) {
    return this.db.transaction(async tx=>{
      const {client}=tx;
      await this.access.lockPermissionChanges(client,'shared');
      const {rows:[row]}=await client.query<Stored>(`SELECT ${columns} FROM incident_zoom_meetings
        WHERE id=$1 AND project_id=$2 AND state=$3`,[subjectId,projectId,cancelling?'cancelling':'queued']);
      if (!row) return;
      await this.lockMeetingIssue(tx,row);
      const configuration=await this.settings.read(projectId,client,true);
      const recoverOnly=cancelling || row.postStarted;
      const allowed=await this.authorize(client,row,cancelling);
      if (!configuration || (!recoverOnly && (!configuration.enabled || +row.startsAt<=Date.now())) || !allowed) {
        await this.finish(tx,row,this.failedState(row,cancelling),null);
        return;
      }
      const clientSecret=await this.secrets.read(client,zoomSecret(projectId));
      if (!clientSecret) {
        await this.finish(tx,row,this.failedState(row,cancelling),null);
        return;
      }
      return {row,configuration:{...configuration,clientSecret}};
    });
  }

  private async run(job:EcosystemJob,signal:AbortSignal,cancelling:boolean) {
    const work=await this.initial(job,cancelling);
    if (!work) return 'discarded' as const;
    const {row,configuration}=work;
    const meeting={id:row.id,topic:row.topic,startsAt:row.startsAt.toISOString(),duration:row.duration};
    const hostUser=row.userHosted?row.actorId??undefined:undefined;
    let token:string|undefined;
    try {
      token=await this.authorization.token(row.projectId,hostUser,configuration,signal);
      const host=row.userHosted?'me':configuration.host!;
      signal.throwIfAborted();
      if (!await this.confirm(work,cancelling)) return 'discarded' as const;
      if (cancelling) {
        const id=row.remoteId??(await this.provider.recover(token,host,meeting,signal)).remoteId;
        await this.provider.cancel(token,id,signal);
        await this.db.transaction(tx=>this.finish(tx,row,'cancelled',null));
        return;
      }
      const result=row.postStarted
        ? await this.provider.recover(token,host,meeting,signal)
        : await this.provider.create(token,host,meeting,signal);
      await this.db.transaction(tx=>this.finish(tx,row,'scheduled',result));
    } catch (error) {
      if (error instanceof ZoomCredentialRejected) await this.authorization.revoked(row.projectId,hostUser,configuration,token);
      await this.onFailure(job,row,cancelling,error);
    }
  }

  private async change({subjectId,projectId,attempts}:EcosystemJob,signal:AbortSignal,recording:boolean) {
    const work=await this.db.transaction(async tx=>{
      const {client}=tx;
      await this.access.lockPermissionChanges(client,'shared');
      const {rows:[row]}=await client.query<Stored>(`SELECT ${columns} FROM incident_zoom_meetings
        WHERE id=$1 AND project_id=$2 AND remote_id IS NOT NULL AND
          CASE WHEN $3 THEN recording_pending ELSE state='rescheduling' AND pending_starts_at IS NOT NULL END`,
      [subjectId,projectId,recording]);
      if (!row) return;
      const active=await this.lockMeetingIssue(tx,row);
      const configuration=await this.settings.read(projectId,client,true);
      const clientSecret=configuration&&await this.secrets.read(client,zoomSecret(projectId));
      if (!active || !configuration || (!recording&&!configuration.enabled) || !clientSecret || !await this.authorize(client,row,true)) {
        await this.finishChange(tx,row,recording,null);
        return;
      }
      return {row,configuration:{...configuration,clientSecret}};
    });
    if (!work) return 'discarded' as const;
    const {row,configuration}=work;
    let result:Awaited<ReturnType<ZoomProvider['reschedule']>>|string|null=null;
    const hostUser=row.userHosted?row.actorId??undefined:undefined;
    let token:string|undefined;
    try {
      token=await this.authorization.token(projectId,hostUser,configuration,signal);
      signal.throwIfAborted();
      if (!await this.confirm(work,true,recording?'recording':'reschedule')) return 'discarded' as const;
      result=recording?await this.provider.recording(token,row.remoteId!,signal)
        :await this.provider.reschedule(token,row.remoteId!,row.pendingStartsAt!.toISOString(),signal);
    } catch (error) {
      if (error instanceof ZoomCredentialRejected) await this.authorization.revoked(projectId,hostUser,configuration,token);
      if (signal.aborted || (!(error instanceof ZoomRejected) && attempts<8)) throw error;
    }
    await this.db.transaction(tx=>this.finishChange(tx,row,recording,result));
  }

  private async finishChange(tx:Transaction,row:Stored,recording:boolean,
    result:Awaited<ReturnType<ZoomProvider['reschedule']>>|string|null) {
    if (!recording) {
      await this.finish(tx,row,result?'scheduled':'failed',typeof result==='object'?result:null);
      return;
    }
    await this.lockMeetingIssue(tx,row);
    const saved=await tx.client.query(`UPDATE incident_zoom_meetings SET recording_url=$3,recording_pending=false,
      version=version+1 WHERE id=$1 AND version=$2 AND recording_pending`,[row.id,row.version,result]);
    if (saved.rowCount) this.publish(tx,row,row.state);
  }

  private async confirm({row,configuration}:NonNullable<Awaited<ReturnType<ZoomMeetings['initial']>>>,cancelling:boolean,
    operation?:'recording'|'reschedule') {
    return this.db.transaction(async tx=>{
      const {client}=tx;
      await this.access.lockPermissionChanges(client,'shared');
      const active=await this.lockMeetingIssue(tx,row);
      const settings=await this.settings.read(row.projectId,client,true);
      if (settings?.version!==configuration.version) throw new Error('Zoom configuration changed during OAuth');
      const {rows:[current]}=await client.query<Stored>(
        `SELECT ${columns} FROM incident_zoom_meetings WHERE id=$1 AND state=$2 AND version=$3 FOR UPDATE`,
      [row.id,row.state,row.version]);
      if (!current) return false;
      if (!active || !await this.authorize(client,current,cancelling)) {
        if (operation) await this.finishChange(tx,current,operation==='recording',null);
        else await this.finish(tx,current,this.failedState(current,cancelling),null);
        return false;
      }
      if (!cancelling && !current.postStarted)
        await client.query('UPDATE incident_zoom_meetings SET post_started=true WHERE id=$1',[row.id]);
      return true;
    });
  }

  private async onFailure(job:EcosystemJob,row:Stored,cancelling:boolean,error:unknown) {
    const retrySafe=!cancelling && !row.postStarted && (error instanceof ZoomRejected || error instanceof ZoomRateLimited);
    await this.db.transaction(async tx=>{
      await this.lockMeetingIssue(tx,row);
      if (retrySafe) {
        const {rows:[current]}=await tx.client.query<Stored>(`
          UPDATE incident_zoom_meetings SET post_started=false WHERE id=$1 AND (version=$2 OR state='cancelling')
          RETURNING ${columns}`,[row.id,row.version]);
        if (current?.state==='cancelling') {
          await this.finish(tx,current,'cancelled',null);
          return;
        }
      }
      if (!(error instanceof ZoomRejected) && job.attempts<8) return;
      const {rows:[current]}=await tx.client.query<Stored>(
        `SELECT ${columns} FROM incident_zoom_meetings WHERE id=$1 AND state=$2 AND version=$3 FOR UPDATE`,
      [row.id,row.state,row.version]);
      if (current) await this.finish(tx,current,this.failedState(current,cancelling),null);
    });
    if (!(error instanceof ZoomRejected)) throw new Error('Zoom background operation failed');
  }

  private failedState(row:Stored,cancelling:boolean):ZoomMeeting['state'] {
    if (cancelling && row.remoteId) return 'failed';
    return row.postStarted?'uncertain':'failed';
  }

  private async lockMeetingIssue({client}:Transaction,row:Stored) {
    const {rows:[issue]}=await client.query<{project_id:string}>(`
      SELECT project_id FROM issues WHERE id=$1 AND deleted_at IS NULL FOR NO KEY UPDATE`,[row.issueId]);
    return issue?.project_id;
  }

  private async finish(tx:Transaction,row:Stored,state:ZoomMeeting['state'],
    result:{remoteId:string;joinUrl:string;startsAt:string}|null) {
    const issueProject=await this.lockMeetingIssue(tx,row);
    const projection=async()=>(await tx.client.query<{starts_at:Date}>(`SELECT starts_at FROM incident_zoom_issue_schedule
      WHERE issue_id=$1`,[row.issueId])).rows[0]?.starts_at.toISOString()??null;
    const before=issueProject?await projection():null;
    const {rows:[saved]}=await tx.client.query<{state:ZoomMeeting['state']}>(`
      UPDATE incident_zoom_meetings SET remote_id=coalesce($4,remote_id),join_url=CASE WHEN $3='cancelled' THEN NULL ELSE coalesce($5,join_url) END,
        confirmed_at=coalesce($6,confirmed_at),pending_starts_at=NULL,
        state=CASE WHEN version<>$2 THEN state ELSE $3 END,
        version=version+CASE WHEN version<>$2 THEN 0 ELSE 1 END
        WHERE id=$1 AND (version=$2 OR (state='cancelling' AND $3='scheduled' AND $4::text IS NOT NULL))
        RETURNING state`,
    [row.id,row.version,state,result?.remoteId??null,result?.joinUrl??null,result?.startsAt??null]);
    if (!saved || saved.state!==state || !issueProject) return;
    const actorId=row.state==='queued'?row.actorId:row.cancellationActorId;
    const after=await projection();
    if (actorId && before!==after) {
      await recordIssueChanges(tx,{id:row.issueId,projectId:issueProject},actorId,
        [{field:'zoomMeeting',before,after}]);
    }
    this.publish(tx,{...row,projectId:issueProject},state);
  }

  private publish(tx:Transaction,row:Stored,state:ZoomMeeting['state']) {
    tx.publish({type:'incidents.zoom.meeting',payload:{projectId:row.projectId,issueId:row.issueId,meetingId:row.id,state}});
  }
}

@Controller('issues/:issueKey/incidents/zoom')
@IssueScopeErrors()
export class ZoomMeetingsController {
  constructor(@Inject(ZoomMeetings) private readonly meetings:ZoomMeetings) {}

  @Get() @Require('issue.view','issueKey') @Header('Cache-Control','no-store') @ApiResponse(zoomMeetingDetailsSchema)
  read(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) key:string,@ApiQuery(pageSchema) query:unknown) {
    return this.meetings.details(req.actor,parse(issueKeySchema,key),parse(pageSchema,query));
  }

  @Post() @Require(manageZoom,'issueKey') @HttpCode(202) @Header('Cache-Control','no-store')
  @ApiResponse(zoomMeetingSchema) @ApiAdditionalResponse(409)
  schedule(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) key:string,
    @ApiBody(zoomMeetingInputSchema) body:unknown,@ApiQuery(noIncidentQuery) query:unknown) {
    parse(noIncidentQuery,query);
    return this.meetings.schedule(req.actor,parse(issueKeySchema,key),parse(zoomMeetingInputSchema,body));
  }

  @Delete(':meetingId') @Require(manageZoom,'issueKey') @UnscopedParams('meetingId')
  @HttpCode(202) @Header('Cache-Control','no-store') @ApiResponse(zoomMeetingSchema) @ApiAdditionalResponse(409)
  cancel(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) key:string,
    @ApiParam('meetingId',idSchema) id:string,@ApiQuery(versionQuery) query:unknown) {
    return this.meetings.cancel(req.actor,parse(issueKeySchema,key),parse(idSchema,id),parse(versionQuery,query).version);
  }

  @Patch(':meetingId') @Require(manageZoom,'issueKey') @UnscopedParams('meetingId')
  @HttpCode(202) @Header('Cache-Control','no-store') @ApiResponse(zoomMeetingSchema) @ApiAdditionalResponse(409)
  reschedule(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) key:string,@ApiParam('meetingId',idSchema) id:string,
    @ApiBody(zoomRescheduleInputSchema) body:unknown,@ApiQuery(noIncidentQuery) query:unknown) {
    parse(noIncidentQuery,query);
    const {version,startsAt}=parse(zoomRescheduleInputSchema,body);
    return this.meetings.mutate(req.actor,parse(issueKeySchema,key),parse(idSchema,id),version,startsAt);
  }

  @Post(':meetingId/recording') @Require(manageZoom,'issueKey') @UnscopedParams('meetingId')
  @HttpCode(202) @Header('Cache-Control','no-store') @ApiResponse(zoomMeetingSchema) @ApiAdditionalResponse(409)
  recording(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) key:string,@ApiParam('meetingId',idSchema) id:string,
    @ApiBody(versionBody) body:unknown,@ApiQuery(noIncidentQuery) query:unknown) {
    parse(noIncidentQuery,query);
    return this.meetings.mutate(req.actor,parse(issueKeySchema,key),parse(idSchema,id),parse(versionBody,body).version);
  }
}
