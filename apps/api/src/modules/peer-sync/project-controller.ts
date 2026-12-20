import {Controller,Get,Header,HttpCode,Inject,Post,Req,StreamableFile} from '@nestjs/common';
import {idSchema,projectSyncControl,projectSyncPasses,projectSyncPreview,projectSyncPreviewRequest,projectSyncProjects,projectSyncQuery,projectSyncRemap,projectSyncSelection,
  projectSyncReport,projectSyncReportQuery,projectSyncStart,projectSyncStatus} from '@taskcup/shared';
import {ApiError,parse,Require,UnscopedParams,type ActorRequest} from '../../core';
import {chargeRead,ManualReadQuota} from '../../core/api-admission';
import {ApiBody,ApiMediaType,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {ProjectPasses} from './project-passes';
import {Readable} from 'node:stream';
import {projectReportCsv,projectReportPages} from './project-reports';
import {SourceFailure} from './project-source';

function selection(req:ActorRequest,project:string,site:string) {
  return {actor:req.actor,projectId:parse(idSchema,project).toLowerCase(),siteId:parse(idSchema,site).toLowerCase()};
}

async function remoteResult<T>(result:Promise<T>) {
  try {return await result;}
  catch (error) {
    if (!(error instanceof SourceFailure)) throw error;
    if (error.reason==='authorization') throw new ApiError(409,'PROJECT_SOURCE_AUTHORIZATION','Reconnect the source account');
    if (error.reason==='incomplete-search') throw new ApiError(503,'PROJECT_SOURCE_INCOMPLETE_SEARCH','Jira reported incomplete search results. Retry the project transfer.');
    if (error.reason==='invalid-cursor') throw new ApiError(400,'INVALID_INPUT','Reload the project list');
    if (error.reason==='write-denied') throw new ApiError(409,'PROJECT_WRITEBACK_PERMISSION','The source credential cannot change issues in this project. Grant it write access and try again.');
    if (error.reason==='unavailable' && error.detail==='project')
      throw new ApiError(409,'PROJECT_SOURCE_NOT_FOUND','The source has no such project or does not show it to the connected account. Check the project and the access of the account.');
    throw new ApiError(503,'PROJECT_SOURCE_UNAVAILABLE','The source is temporarily unavailable');
  }
}

@Controller('projects/:projectId/peer-sites/:peerSiteId/project-sync')
@Require('peer-sync.manage','projectId')
export class ProjectPassController {
  constructor(@Inject(ProjectPasses) private readonly passes:ProjectPasses) {}

  @Get('projects') @UnscopedParams('peerSiteId') @Header('Cache-Control','no-store') @ApiResponse(projectSyncProjects)
  projects(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) project:string,@ApiParam('peerSiteId',idSchema) site:string,
    @ApiQuery(projectSyncQuery) input:unknown) {
    const scope=selection(req,project,site),data=parse(projectSyncQuery,input);
    return remoteResult(this.passes.projectsPage(scope,data.cursor));
  }

  @Get('passes') @UnscopedParams('peerSiteId') @Header('Cache-Control','no-store') @ApiResponse(projectSyncPasses)
  localPasses(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) project:string,@ApiParam('peerSiteId',idSchema) site:string,
    @ApiQuery(projectSyncQuery) input:unknown) {
    const scope=selection(req,project,site),data=parse(projectSyncQuery,input);
    return remoteResult(this.passes.projectsPage(scope,data.cursor,true));
  }

  @Get('status') @UnscopedParams('peerSiteId') @Header('Cache-Control','no-store') @ApiResponse(projectSyncStatus)
  status(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) project:string,@ApiParam('peerSiteId',idSchema) site:string,
    @ApiQuery(projectSyncSelection) input:unknown) {
    const scope=selection(req,project,site),data=parse(projectSyncSelection,input);
    return remoteResult(this.passes.status(scope,data.remoteProject));
  }

  @Get('report') @UnscopedParams('peerSiteId') @Header('Cache-Control','no-store') @ApiResponse(projectSyncReport)
  report(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) project:string,@ApiParam('peerSiteId',idSchema) site:string,
    @ApiQuery(projectSyncReportQuery) input:unknown) {
    const scope=selection(req,project,site),data=parse(projectSyncReportQuery,input);
    return this.passes.report(scope,data.remoteProject,data.cursor);
  }

  @Get('report.csv') @UnscopedParams('peerSiteId') @Header('Cache-Control','no-store') @ApiMediaType('text/csv') @ManualReadQuota()
  async reportCsv(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) project:string,@ApiParam('peerSiteId',idSchema) site:string,
    @ApiQuery(projectSyncSelection) input:unknown) {
    const scope=selection(req,project,site),data=parse(projectSyncSelection,input);
    const pages=await chargeRead(req,()=>projectReportPages(cursor=>this.passes.report(scope,data.remoteProject,cursor)),
      {rows:result=>result.reduce((total,page)=>total+page.items.length,0)});
    return new StreamableFile(Readable.from(projectReportCsv(pages),{objectMode:false}),{type:'text/csv; charset=utf-8',
      disposition:'attachment; filename="project-transfer-report.csv"'});
  }

  @Post('preview') @UnscopedParams('peerSiteId') @Header('Cache-Control','no-store') @ApiResponse(projectSyncPreview) @HttpCode(200)
  preview(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) project:string,@ApiParam('peerSiteId',idSchema) site:string,
    @ApiBody(projectSyncPreviewRequest) input:unknown) {
    const scope=selection(req,project,site),data=parse(projectSyncPreviewRequest,input);
    return remoteResult(this.passes.preview(scope,data.remoteProject,data.columns));
  }

  @Post('start') @UnscopedParams('peerSiteId') @Header('Cache-Control','no-store') @ApiResponse(projectSyncStatus) @HttpCode(200)
  start(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) project:string,@ApiParam('peerSiteId',idSchema) site:string,
    @ApiBody(projectSyncStart) input:unknown) {
    const scope=selection(req,project,site),data=parse(projectSyncStart,input);
    return remoteResult(this.passes.start(scope,data.remoteProject,data.mapping,data.confirmUnrestricted,data.targetKey,data.snapshotTotal));
  }

  @Post('mapping') @UnscopedParams('peerSiteId') @Header('Cache-Control','no-store') @ApiResponse(projectSyncStatus) @HttpCode(200)
  mapping(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) project:string,@ApiParam('peerSiteId',idSchema) site:string,
    @ApiBody(projectSyncRemap) input:unknown) {
    const scope=selection(req,project,site),data=parse(projectSyncRemap,input);
    return remoteResult(this.passes.remap(scope,data.remoteProject,data.mapping,data.revision));
  }

  @Post('control') @UnscopedParams('peerSiteId') @Header('Cache-Control','no-store') @ApiResponse(projectSyncStatus) @HttpCode(200)
  control(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) project:string,@ApiParam('peerSiteId',idSchema) site:string,
    @ApiBody(projectSyncControl) input:unknown) {
    const scope=selection(req,project,site),data=parse(projectSyncControl,input);
    return remoteResult(this.passes.control(scope,data));
  }
}
