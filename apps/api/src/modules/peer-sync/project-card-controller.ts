import {Controller,Get,Header,HttpCode,Inject,Req,Res} from '@nestjs/common';
import {idSchema,issueKeySchema} from '@taskcup/shared';
import type {Response} from 'express';
import {parse,Require,UnscopedParams,type ActorRequest} from '../../core';
import {z} from 'zod';
import {FixedReadQuota} from '../../core/api-admission';
import {ApiMediaType,ApiParam,ApiResponse} from '../../core/api-schema';
import {notFound,PeerSyncStore} from './sync-store';

@Controller('projects/:projectId/imported-issue-cards/:siteId')
@Require('issue.view','projectId')
export class ProjectCardController {
  constructor(@Inject(PeerSyncStore) private readonly store:PeerSyncStore) {}

  @Get(':sourceKey') @UnscopedParams('siteId','sourceKey') @HttpCode(303) @FixedReadQuota('A redirect to one issue card') @ApiMediaType('text/plain') @ApiResponse(z.string()) @Header('Cache-Control','private, no-store')
  async open(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) projectId:string,
    @ApiParam('siteId',idSchema) siteId:string,@ApiParam('sourceKey',issueKeySchema) sourceKey:string,@Res() res:Response) {
    const key=await this.store.db.transaction(async tx=>{
      const {rows}=await tx.client.query<{id:string}>(`SELECT DISTINCT b.issue_id AS id FROM peer_project_passes origin
        JOIN peer_sites s ON s.id=origin.site_id JOIN peer_project_passes p ON p.site_id=origin.site_id
          OR p.source_site_id=origin.source_site_id OR p.source_resource_id=origin.source_resource_id
        JOIN peer_project_issue_keys k ON k.site_id=p.site_id AND k.remote_key=$3
        JOIN peer_sync_bindings b ON b.id=k.binding_id WHERE s.project_id=$1 AND s.id=$2 LIMIT 2`,
      [parse(idSchema,projectId),parse(idSchema,siteId),parse(issueKeySchema,sourceKey)]);
      if (rows.length!==1) throw notFound();
      return (await this.store.reader.find(req.actor,{id:rows[0]!.id},tx.client)).key;
    });
    return res.redirect(303,'/browse/'+key);
  }
}
