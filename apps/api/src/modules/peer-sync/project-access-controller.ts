import {restoreHeldFile} from './project-file-audience';
import {applySourceLevels,releaseGeneration} from './project-visibility';
import {Controller,Get,Header,HttpCode,Inject,Post,Req} from '@nestjs/common';
import {issueKeySchema,type Actor} from '@taskcup/shared';
import {z} from 'zod';
import {ApiBody,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {parse,Require,type ActorRequest} from '../../core';
import {IssueScopeErrors,recordIssueChanges} from '../issues';
import {notFound,PeerSyncStore} from './sync-store';
import {attachmentSource} from './providers/source-links';

const empty=z.object({}).strict();
const file=z.object({remoteId:z.string().min(1).max(255)}).strict();
const state=z.object({restricted:z.boolean(),keptOpen:z.boolean(),attachments:z.array(file.extend({name:z.string(),sourceUrl:z.string().url().optional()}))});

@Controller('issues/:issueKey/project-source-access')
@IssueScopeErrors()
@Require('project.update','issueKey')
export class ProjectAccessController {
  constructor(@Inject(PeerSyncStore) private readonly store:PeerSyncStore) {}

  @Get() @Header('Cache-Control','no-store') @ApiResponse(state)
  access(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) key:string,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.read(req.actor,key);
  }

  @Post('keep-open') @HttpCode(200) @ApiResponse(state)
  keepOpen(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) key:string,@ApiBody(empty) body:unknown) {
    parse(empty,body);
    return this.read(req.actor,key,{kind:'issue'});
  }

  @Post('open-attachment') @HttpCode(200) @ApiResponse(state)
  openAttachment(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) key:string,@ApiBody(file) body:unknown) {
    const {remoteId}=parse(file,body);
    return this.read(req.actor,key,{kind:'attachment',remoteId});
  }

  private read(actor:Actor,key:string,action?:{kind:'issue'}|{kind:'attachment';remoteId:string}) {
    return this.store.db.transaction(async tx=>{
      await this.store.access.lockPermissionChanges(tx.client,'shared');
      const scope=await this.store.reader.find(actor,{key:parse(issueKeySchema,key)},tx.client);
      if (action) await tx.client.query(`SELECT FROM peer_project_passes p JOIN peer_sync_bindings b ON b.site_id=p.site_id
        WHERE b.issue_id=$1 FOR UPDATE OF p`,[scope.id]);
      const issue=action?await this.store.reader.find(actor,{id:scope.id},tx.client,true):scope;
      await this.store.access.requireProject(actor,'project.update',issue.projectId,tx.client,issue.id,action?'write':'read');
      const {rows:[binding]}=await tx.client.query<{id:string;site:string;restricted:boolean;kept:boolean;provider:string;base:string}>(`SELECT b.id,p.site_id AS site,
        s.provider,s.base_url AS base,coalesce(a.restricted,false) AS restricted,coalesce(a.kept_open,false) AS kept FROM peer_sync_bindings b
        JOIN peer_project_passes p ON p.site_id=b.site_id JOIN peer_sites s ON s.id=p.source_site_id LEFT JOIN peer_project_issue_access a ON a.binding_id=b.id
        WHERE b.issue_id=$1`,[issue.id]);
      if (!binding) {
        if (action) throw notFound();
        return {restricted:false,keptOpen:false,attachments:[]};
      }
      if (action?.kind==='issue') {
        if (!binding.restricted) throw notFound();
        if (!binding.kept) {
          await tx.client.query(`UPDATE peer_project_issue_access a SET kept_open=true,release_after=NULL,releasing=${releaseGeneration} WHERE binding_id=$1 AND restricted`,[binding.id]);
          await applySourceLevels(tx,{projectId:issue.projectId,siteId:binding.site},[issue.id]);
          await recordIssueChanges(tx,issue,actor.id,[{field:'peerSync',before:'restricted',after:'kept-open'}]);
          binding.kept=true;
        }
      } else if (action) {
        const row=await tx.client.query(`UPDATE peer_project_attachment_access SET approved=true WHERE binding_id=$1 AND remote_id=$2
          AND NOT approved RETURNING remote_id`,[binding.id,action.remoteId]);
        if (!row.rowCount) throw notFound();
        await restoreHeldFile(tx,binding.id,action.remoteId);
        await tx.client.query(`INSERT INTO peer_project_detail_pages(site_id,binding_id,kind) VALUES($1,$2,'attachment')
          ON CONFLICT DO NOTHING`,[binding.site,binding.id]);
        await tx.client.query('UPDATE peer_project_passes SET ready_at=clock_timestamp() WHERE site_id=$1',[binding.site]);
        await recordIssueChanges(tx,issue,actor.id,[{field:'peerSync',before:'restricted-attachment',after:action.remoteId}]);
      }
      const {rows:attachments}=await tx.client.query<{remoteId:string;name:string}>(`SELECT remote_id AS "remoteId",name
        FROM peer_project_attachment_access WHERE binding_id=$1 AND NOT approved ORDER BY remote_id`,[binding.id]);
      return {restricted:binding.restricted,keptOpen:binding.kept,attachments:attachments.map(file=>({
        ...file,...attachmentSource(binding.provider,binding.base,file.remoteId),
      }))};
    });
  }
}
