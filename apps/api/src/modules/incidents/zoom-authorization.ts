import {Controller,Get,Header,Inject,Injectable,Post,Req,Res, type OnModuleInit} from '@nestjs/common';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {urlCheck,issueKeySchema,type Actor,type ZoomSettings} from '@taskcup/shared';
import type {Response} from 'express';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {AccessService,ApiError,Database,parse,Require,SessionOnly,type ActorRequest} from '../../core';
import {FixedReadQuota} from '../../core/api-admission';
import {ApiAdditionalResponse,ApiBody,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {siteBaseUrl} from '../../core/site-settings';
import {currentQueuedActor} from '../../core/queued-actor';
import {EcosystemJobs,type EcosystemJob} from '../ecosystem-jobs';
import {IssueReader,IssueScopeErrors} from '../issues';
import {SecretStore} from '../secrets';
import {ZoomProvider,ZoomRejected} from './zoom-provider';
import {manageZoom,noIncidentQuery,ZoomConfiguration,zoomSecret} from './zoom-settings';

type Connection=Pick<PoolClient,'query'>;
type Grant={clientId:string;access:string;refresh:string;expiresAt:number};
type Authorization={project_id:string;user_id:string;attempt_id:string;configuration_version:number;issue_key:string;session_id:string};
const grantKey=(projectId:string,userId:string)=>({namespace:'incidents.zoom-user',reference:projectId+':'+userId});
const codeKey=(id:string)=>({namespace:'incidents.zoom-code',reference:id});
const kind='incidents.zoom.authorize';
const hash=(state:string)=>createHash('sha256').update(state).digest('hex');
const unavailable=()=>new ApiError(404,'NOT_FOUND','Resource not found');
const required=()=>new ApiError(409,'ZOOM_AUTH_REQUIRED','Connect your Zoom account before scheduling');

@Injectable()
export class ZoomAuthorization implements OnModuleInit {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(IssueReader) private readonly issues:IssueReader,
    @Inject(ZoomConfiguration) private readonly settings:ZoomConfiguration,
    @Inject(SecretStore) private readonly secrets:SecretStore,
    @Inject(EcosystemJobs) private readonly jobs:EcosystemJobs,
    @Inject(ZoomProvider) private readonly provider:ZoomProvider,
  ) {}

  onModuleInit() {this.jobs.register(kind,(job,signal)=>this.exchange(job,signal));}

  private async redirectUri(client:Connection) {return await siteBaseUrl(client)+'/api/incidents/zoom/oauth/callback';}

  private async grant(client:Connection,projectId:string,userId:string,clientId:string) {
    const stored=await this.secrets.read(client,grantKey(projectId,userId));
    if (!stored) return;
    const grant=JSON.parse(stored) as Grant;
    return grant.clientId===clientId?grant:undefined;
  }

  async status(client:Connection,projectId:string,userId:string,configuration:ZoomSettings|null) {
    if (configuration?.authorizationMode!=='user') return null;
    if (await this.grant(client,projectId,userId,configuration.clientId)) return 'connected' as const;
    const pending=await client.query(`SELECT FROM incident_zoom_authorizations
      WHERE project_id=$1 AND user_id=$2 AND state_hash IS NULL AND expires_at>statement_timestamp()`,[projectId,userId]);
    return pending.rowCount?'pending' as const:'required' as const;
  }

  start(actor:Actor,key:string) {
    return this.db.transaction(async ({client})=>{
      const {id,projectId}=await this.issues.find(actor,{key},client);
      await this.access.requireProject(actor,manageZoom,projectId,client,id,'write');
      const configuration=await this.settings.read(projectId,client,true);
      if (!configuration?.enabled || configuration.authorizationMode!=='user' || !configuration.credentialConfigured)
        throw required();
      const state=randomBytes(32).toString('base64url');
      const callback=await this.redirectUri(client);
      await client.query(`INSERT INTO incident_zoom_authorizations(
        project_id,user_id,attempt_id,session_id,state_hash,configuration_version,expires_at,issue_key)
        VALUES($1,$2,$3,$4,$5,$6,statement_timestamp()+interval '10 minutes',$7)
        ON CONFLICT(project_id,user_id) DO UPDATE SET attempt_id=excluded.attempt_id,session_id=excluded.session_id,
          state_hash=excluded.state_hash,configuration_version=excluded.configuration_version,
          expires_at=excluded.expires_at,issue_key=excluded.issue_key`,
      [projectId,actor.id,randomUUID(),actor.sessionId,hash(state),configuration.version,key]);
      return {url:'https://zoom.us/oauth/authorize?'+new URLSearchParams({
        response_type:'code',client_id:configuration.clientId,redirect_uri:callback,state,
      })};
    });
  }

  callback(actor:Actor,state:string,code?:string) {
    return this.db.transaction(async tx=>{
      const {client}=tx;
      const {rows:[attempt]}=await client.query<Authorization>(`
        UPDATE incident_zoom_authorizations SET state_hash=NULL
        WHERE state_hash=$1 AND user_id=$2 AND session_id=$3 AND expires_at>statement_timestamp()
        RETURNING project_id,user_id,attempt_id,configuration_version,issue_key,session_id`,[hash(state),actor.id,actor.sessionId]);
      if (!attempt) throw unavailable();
      if (!code) {
        await client.query('DELETE FROM incident_zoom_authorizations WHERE attempt_id=$1',[attempt.attempt_id]);
      } else {
        await this.secrets.put(client,codeKey(attempt.attempt_id),code);
        await this.jobs.enqueue(tx,attempt.project_id,kind,attempt.attempt_id,attempt.attempt_id);
      }
      return '/browse/'+encodeURIComponent(attempt.issue_key);
    });
  }

  private async exchange(job:EcosystemJob,signal:AbortSignal) {
    const configuration=await this.settings.read(job.projectId);
    const {rows:[attempt]}=await this.db.pool.query<Authorization>(`
      SELECT project_id,user_id,attempt_id,configuration_version,issue_key,session_id FROM incident_zoom_authorizations
      WHERE attempt_id=$1 AND project_id=$2 AND state_hash IS NULL AND expires_at>statement_timestamp()`,[job.subjectId,job.projectId]);
    if (!attempt || !configuration?.enabled || configuration.version!==attempt.configuration_version) return 'discarded' as const;
    const actor=await currentQueuedActor(this.db.pool,attempt.user_id,attempt.project_id,{
      sessionId:attempt.session_id,tokenId:null,delegated:false,scopedProjects:null,
    });
    if (!actor || !await this.access.can(actor,manageZoom,{projectId:attempt.project_id},this.db.pool,'write')) return 'discarded' as const;
    const code=await this.secrets.read(this.db.pool,codeKey(attempt.attempt_id));
    const clientSecret=await this.secrets.read(this.db.pool,zoomSecret(job.projectId));
    if (!code || !clientSecret) return 'discarded' as const;
    let grant:Grant|undefined;
    try {
      grant={clientId:configuration.clientId,...await this.provider.authorizeUser(
        {...configuration,clientSecret},code,await this.redirectUri(this.db.pool),signal)};
    } catch (error) {
      if (!(error instanceof ZoomRejected) && job.attempts<8) throw error;
    }
    await this.db.transaction(async ({client})=>{
      const active=await this.settings.read(job.projectId,client,true);
      const {rowCount}=await client.query('DELETE FROM incident_zoom_authorizations WHERE attempt_id=$1',[attempt.attempt_id]);
      if (rowCount && grant && active?.version===attempt.configuration_version)
        await this.secrets.put(client,grantKey(job.projectId,attempt.user_id),JSON.stringify(grant));
      await this.secrets.remove(client,codeKey(attempt.attempt_id));
    });
  }

  async token(projectId:string,userId:string|undefined,configuration:ZoomSettings&{clientSecret:string},signal:AbortSignal) {
    if (!userId) {
      if (!configuration.accountId) throw new ZoomRejected();
      return this.provider.authorize({...configuration,accountId:configuration.accountId},signal);
    }
    const previous=await this.grant(this.db.pool,projectId,userId,configuration.clientId);
    if (!previous) throw new ZoomRejected();
    if (previous.expiresAt>Date.now()+30_000) return previous.access;
    let next;
    try {
      next=await this.provider.refreshUser(configuration,previous.refresh,signal);
    } catch (error) {
      if (error instanceof ZoomRejected) await this.db.transaction(async ({client})=>{
        const current=await this.grant(client,projectId,userId,configuration.clientId);
        if (current?.refresh===previous.refresh) await this.secrets.remove(client,grantKey(projectId,userId));
      });
      throw error;
    }
    await this.db.transaction(async ({client})=>{
      const current=await this.grant(client,projectId,userId,configuration.clientId);
      if (current?.refresh===previous.refresh)
        await this.secrets.put(client,grantKey(projectId,userId),JSON.stringify({clientId:configuration.clientId,...next}));
    });
    return next.access;
  }

  revoked(projectId:string,userId:string|undefined,configuration:ZoomSettings,accessToken:string|undefined) {
    if (!userId || !accessToken) return;
    return this.db.transaction(async ({client})=>{
      const current=await this.grant(client,projectId,userId,configuration.clientId);
      if (current?.access===accessToken) await this.secrets.remove(client,grantKey(projectId,userId));
    });
  }
}

const authQuery=z.object({state:z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  code:z.string().min(1).max(2048).regex(/^[\x21-\x7e]+$/).optional(),error:z.string().max(512).optional(),
  error_description:z.string().max(2048).optional(),
}).strict().refine(value=>Boolean(value.code)!==Boolean(value.error));

@Controller('issues/:issueKey/incidents/zoom/authorize')
@IssueScopeErrors() @SessionOnly() @Require(manageZoom,'issueKey')
export class ZoomAuthorizeController {
  constructor(@Inject(ZoomAuthorization) private readonly authorization:ZoomAuthorization) {}

  @Post() @Header('Cache-Control','no-store') @ApiResponse(z.object({url:z.string().check(urlCheck)})) @ApiAdditionalResponse(409)
  start(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) key:string,
    @ApiBody(noIncidentQuery) body:unknown,@ApiQuery(noIncidentQuery) query:unknown) {
    parse(noIncidentQuery,body);
    parse(noIncidentQuery,query);
    return this.authorization.start(req.actor,parse(issueKeySchema,key));
  }
}

@Controller('incidents/zoom/oauth')
@SessionOnly() @Require('oauth.self')
export class ZoomAuthorizationCallbackController {
  constructor(@Inject(ZoomAuthorization) private readonly authorization:ZoomAuthorization) {}

  @Get('callback') @Header('Cache-Control','no-store') @ApiResponse(z.void())
  @FixedReadQuota('OAuth redirect')
  @ApiAdditionalResponse({status:303,schema:z.void()})
  async callback(@Req() req:ActorRequest,@ApiQuery(authQuery) input:unknown,@Res() response:Response) {
    const {state,code}=parse(authQuery,input);
    response.redirect(303,await this.authorization.callback(req.actor,state,code));
  }
}
