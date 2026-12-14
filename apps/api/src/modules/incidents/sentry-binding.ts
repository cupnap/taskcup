import {Controller,Get,Header,HttpCode,Inject,Post,Req} from '@nestjs/common';
import {issueKeySchema,pageSchema,sentryBindingDetailsSchema,sentryBindingInputSchema} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService,ApiError,Database,parse,Require,type ActorRequest} from '../../core';
import {ApiAdditionalResponse,ApiBody,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {lockIssueConfiguration,lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {byName,queryPage} from '../../core/pagination';
import {siteFeatureEnabled} from '../../core/site-settings';
import {requireLiveMutationToken} from '../../core/token-admission';
import {RemoteLinks} from '../issue-extras';
import {IssueReader,IssueScopeErrors,recordIssueChanges,registerIssueExtension} from '../issues';
import {IncidentConnections,missingIncidentResource} from './connections';

const empty=z.object({}).strict();
registerIssueExtension({key:'sentryLink',history:{labelKey:'incidents.sentry.link'}});

@Controller('issues/:issueKey/incidents/sentry')
@IssueScopeErrors()
@Require('issue.edit','issueKey')
export class SentryBindingController {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(IssueReader) private readonly issues:IssueReader,
    @Inject(IncidentConnections) private readonly connections:IncidentConnections,
    @Inject(RemoteLinks) private readonly remoteLinks:RemoteLinks,
  ) {}

  @Get() @Header('Cache-Control','no-store') @ApiResponse(sentryBindingDetailsSchema)
  async list(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) key:string,@ApiQuery(pageSchema) query:unknown) {
    const page=parse(pageSchema,query);
    const issue=await this.issues.find(req.actor,{key:parse(issueKeySchema,key)});
    return queryPage<{id:string;name:string}>(this.db,{
      sql:`SELECT c.id,c.name FROM incident_connections c WHERE c.project_id=$1 AND c.provider='sentry' AND c.enabled
        AND c.sentry_organization IS NOT NULL AND NOT c.sentry_reconnect_required
        AND EXISTS(SELECT FROM integration_secrets s WHERE s.namespace='incidents.sentry-api' AND s.reference=c.id::text)`,
      values:[issue.projectId],cursorContext:'sentry.connections:'+issue.projectId,tupleCursor:true,
    },page,byName);
  }

  @Post() @HttpCode(204) @Header('Cache-Control','no-store') @ApiAdditionalResponse(409)
  link(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) key:string,
    @ApiBody(sentryBindingInputSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    const {connectionId,externalId}=parse(sentryBindingInputSchema,body);
    const issueKey=parse(issueKeySchema,key);
    return this.db.transaction(async tx=>{
      const {client}=tx;
      const original=await this.issues.find(req.actor,{key:issueKey},client);
      await lockIssueConfiguration(client);
      await lockProjectIssueConfiguration(client,original.projectId);
      await this.access.lockPermissionChanges(client,'shared');
      const connection=await this.connections.read(client,connectionId,original.projectId,'FOR SHARE OF c');
      if (connection.provider!=='sentry' || !connection.enabled || !connection.sentrySync || connection.sentrySync.reconnectRequired)
        throw missingIncidentResource();
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[ `incidents.record:${connection.id}:${externalId}`]);
      const issue=await this.issues.find(req.actor,{id:original.id},client,true);
      if (issue.projectId!==original.projectId || issue.archived || !(await client.query(
        'SELECT FROM issues WHERE id=$1 AND security_level_id IS NULL',[issue.id])).rowCount) throw missingIncidentResource();
      await this.access.requireProject(req.actor,'issue.edit',issue.projectId,client,issue.id,'write');
      await requireLiveMutationToken(client,req.actor,issue.projectId);
      const principal=await this.connections.actor(client,connection.actorId,connection.projectId,true);
      if (!await this.issues.canRead(principal,issue.id,issue.projectId,false,client)) throw missingIncidentResource();
      const {rows:[current]}=await client.query<{issue_id:string|null;linked:boolean;state:'open'|'resolved'}>(`
        SELECT issue_id,linked,state FROM incident_records WHERE connection_id=$1 AND external_id=$2`,[connectionId,externalId]);
      if (current?.issue_id===issue.id) return;
      if (current?.linked) throw new ApiError(409,'SENTRY_ALREADY_LINKED','The Sentry issue is already linked');
      await client.query(`INSERT INTO incident_records(connection_id,external_id,issue_id,state,occurred_at,receipt_number,linked)
        VALUES($1,$2,$3,'open',statement_timestamp(),0,true)
        ON CONFLICT(connection_id,external_id) DO UPDATE SET issue_id=excluded.issue_id,linked=true`,
      [connectionId,externalId,issue.id]);
      const scope={projectId:issue.projectId,issueId:issue.id};
      if (await siteFeatureEnabled(client,'links',true) &&
          await this.access.can(req.actor,'issue-extras.remote-links.edit',scope,client,'write') &&
          await this.access.can(req.actor,'link.manage',scope,client,'write')) {
        await this.remoteLinks.upsert(req.actor,issue.key,{
          globalId:`incident:${connectionId}:${externalId}`,application:{name:'Sentry',type:'taskcup.incident.sentry'},
          object:{title:'Sentry #'+externalId,url:connection.sentrySync.baseUrl+'/organizations/'+
            encodeURIComponent(connection.sentrySync.organization)+'/issues/'+externalId+'/'},
        });
      }
      await recordIssueChanges(tx,issue,req.actor.id,[{field:'sentryLink',before:null,after:externalId}]);
      tx.publish({type:'incidents.issue.changed',payload:{...scope,provider:'sentry',state:current?.state??'open'}});
    });
  }
}
