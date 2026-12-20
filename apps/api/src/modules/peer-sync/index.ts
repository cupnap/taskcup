import {ProjectCardController} from './project-card-controller';
import {ProjectAccessController} from './project-access-controller';
import {Controller,Delete,Get,Header,HttpCode,Inject,Module,Patch,Post,Req,Res} from '@nestjs/common';
import {
  idSchema,issueKeySchema,issueRemoteLinkSchema,pageResultSchema,peerSiteDeleteSchema,peerSiteRemovalSchema,peerSiteEditSchema,
  peerSiteInputSchema,peerSiteLinkSchema,peerSiteOAuthSchema,peerSiteSchema,searchPageSchema,
} from '@taskcup/shared';
import type {Response} from 'express';
import {z} from 'zod';
import {parse,Require,UnscopedParams,type ActorRequest} from '../../core';
import {ApiAdditionalResponse,ApiBody,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {featureModule as EcosystemJobsModule} from '../ecosystem-jobs';
import {featureModule as IssueExtrasModule} from '../issue-extras';
import {featureModule as IssuesModule,IssueScopeErrors} from '../issues';
import {SecretsModule} from '../secrets';
import {featureModule as QueryModule} from '../query';
import {featureModule as WorklogModule} from '../worklog';
import {ProjectClassification} from './project-classification';
import {featureModule as ConfigurationModule} from '../issue-config';
import {featureModule as WorkflowModule} from '../workflow';
import {ProjectsModule} from '../projects';
import {ProjectPassController} from './project-controller';
import {ProjectRelationWorker} from './project-relation-worker';
import {ProjectRelations} from './project-relations';
import {ProjectParentLinks} from './project-parent-links';
import {ProjectWebLinks} from './project-web-links';
import {ProjectBatch} from './project-batch';
import {ProjectItemChanges} from './project-item-changes';
import {ProjectDetails} from './project-details';
import {ProjectWriteback} from './project-writeback';
import {ProjectWorker} from './project-worker';
import {ProjectPasses} from './project-passes';
import {ProjectSourceRegistry} from './providers/project-registry';
import {ProjectSources} from './project-sources';
import {PeerBindings} from './bindings';
import {JiraOAuth} from './jira-oauth';
import {PeerReconciler} from './reconciler';
import {PeerSyncRetention} from './retention';
import {managePeerSites,PeerSites,viewPeerSites} from './sites';
import {PeerSyncController,PeerSyncOAuthController,TaskcupPeerChangesController,TaskcupPeerController,TaskcupPeerCreationController} from './sync-controller';
import {PeerSyncItems} from './sync-items';
import {PeerSyncStore} from './sync-store';

const empty=z.object({}).strict();
const sitePage=pageResultSchema(peerSiteSchema);

@Controller('projects/:projectId/peer-sites')
@Require(managePeerSites,'projectId')
class PeerSitesController {
  constructor(@Inject(PeerSites) private readonly sites:PeerSites) {}

  @Get() @Header('Cache-Control','no-store') @ApiResponse(sitePage)
  list(@ApiParam('projectId',idSchema) project:string,@ApiQuery(searchPageSchema) query:unknown) {
    return this.sites.list(parse(idSchema,project).toLowerCase(),query,false);
  }

  @Get('available') @Require(viewPeerSites,'projectId') @Header('Cache-Control','no-store') @ApiResponse(sitePage)
  available(@ApiParam('projectId',idSchema) project:string,@ApiQuery(searchPageSchema) query:unknown) {
    return this.sites.list(parse(idSchema,project).toLowerCase(),query,true);
  }

  @Get('oauth-peers') @Header('Cache-Control','no-store') @ApiResponse(pageResultSchema(peerSiteOAuthSchema))
  oauthPeers(@ApiQuery(searchPageSchema) query:unknown) {
    return this.sites.oauthPeers(query);
  }

  @Post() @ApiResponse(peerSiteSchema) @ApiAdditionalResponse(409)
  create(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) project:string,@ApiBody(peerSiteInputSchema) body:unknown,
    @ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.sites.create(req.actor,parse(idSchema,project).toLowerCase(),parse(peerSiteInputSchema,body));
  }

  @Patch(':peerSiteId') @UnscopedParams('peerSiteId') @ApiResponse(peerSiteSchema) @ApiAdditionalResponse(409)
  edit(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) project:string,@ApiParam('peerSiteId',idSchema) id:string,
    @ApiBody(peerSiteEditSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.sites.edit(req.actor,parse(idSchema,project).toLowerCase(),parse(idSchema,id).toLowerCase(),parse(peerSiteEditSchema,body));
  }

  @Get(':peerSiteId/removal') @UnscopedParams('peerSiteId') @Header('Cache-Control','no-store') @ApiResponse(peerSiteRemovalSchema)
  removal(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) project:string,@ApiParam('peerSiteId',idSchema) id:string) {
    return this.sites.removal(req.actor,parse(idSchema,project).toLowerCase(),parse(idSchema,id).toLowerCase());
  }

  @Delete(':peerSiteId') @UnscopedParams('peerSiteId') @HttpCode(204) @ApiAdditionalResponse(409)
  remove(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) project:string,@ApiParam('peerSiteId',idSchema) id:string,
    @ApiQuery(peerSiteDeleteSchema) query:unknown) {
    const {version,force}=parse(peerSiteDeleteSchema,query);
    return this.sites.remove(req.actor,parse(idSchema,project).toLowerCase(),parse(idSchema,id).toLowerCase(),version,force==='true');
  }
}

@Controller('issues/:issueKey/peer-site-links')
@IssueScopeErrors()
class PeerSiteLinksController {
  constructor(@Inject(PeerSites) private readonly sites:PeerSites) {}

  @Post() @Require('issue-extras.remote-links.edit','issueKey')
  @ApiResponse(issueRemoteLinkSchema) @ApiAdditionalResponse({status:200,schema:issueRemoteLinkSchema},409)
  async link(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) issueKey:string,@ApiBody(peerSiteLinkSchema) body:unknown,
    @ApiQuery(empty) query:unknown,@Res({passthrough:true}) res:Response) {
    parse(empty,query);
    const {status,link}=await this.sites.link(req.actor,parse(issueKeySchema,issueKey),parse(peerSiteLinkSchema,body));
    res.status(status);
    return link;
  }
}

@Module({
  imports:[WorkflowModule,ConfigurationModule,ProjectsModule,IssueExtrasModule,IssuesModule,SecretsModule,EcosystemJobsModule,QueryModule,WorklogModule],
  controllers:[ProjectCardController,ProjectAccessController,ProjectPassController,PeerSitesController,PeerSiteLinksController,PeerSyncController,PeerSyncOAuthController,
    TaskcupPeerController,TaskcupPeerCreationController,TaskcupPeerChangesController],
  providers:[ProjectClassification,ProjectItemChanges,ProjectRelations,ProjectParentLinks,ProjectWebLinks,ProjectBatch,ProjectDetails,ProjectWriteback,ProjectWorker,ProjectRelationWorker,ProjectPasses,ProjectSources,ProjectSourceRegistry,PeerSites,PeerSyncStore,PeerBindings,JiraOAuth,PeerReconciler,PeerSyncItems,PeerSyncRetention],
})
export class featureModule {}
