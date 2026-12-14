import {
  Controller,Delete,Get,Header,HttpCode,Inject,Patch,Post,Put,Req,Res,applyDecorators,
} from '@nestjs/common';
import {idSchema} from '@taskcup/shared';
import type {Response} from 'express';
import {z} from 'zod';
import {AccessService,Database,ReadOnly,Require,UnscopedParams,type ActorRequest,type Transaction} from '../../core';
import {ApiAdditionalResponse,ApiBody,ApiBodyMediaType,ApiMediaType,ApiParam,ApiQuery,ApiResponse,ApiSecurity} from '../../core/api-schema';
import {requireLiveAccountActor} from '../users';
import {DirectoryNameConflict,missingDirectoryItem} from './groups';
import {DirectoryRecords,directoryChanges,type DirectoryChanges} from './records';
import {
  configSchema,definitionSchema,definitionsSchema,groupDraft,listDocument,resourceLocation,resourceType,
  resourceTypeSchema,resourceTypesSchema,schemaDefinition,schemasDocument,serviceProviderConfig,userDraft,
} from './scim-document';
import {applyPatch} from './scim-patch';
import {
  errorOutput,groupInput,groupOutput,invalid,listInput,listOutput,pageSize,patchInput,read,schemas,scimMedia,searchInput,
  selection,userData,userInput,userOutput,type Resource,
} from './scim-schemas';
import {
  groupProductUsers,guardDeactivation,listScimResources,lostProductUsers,readScimResource,scimMembers,scimSource,scimUsername,type Source,
} from './scim-store';

const uri = z.string().min(1).max(256);
const usersPage = listOutput(userOutput.partial().extend({id:idSchema,schemas:z.array(z.string())}));
const groupsPage = listOutput(groupOutput.partial().extend({id:idSchema,schemas:z.array(z.string())}));
function protocol(schema?:z.ZodTypeAny,hasBody=false) {
  const errors = [400,401,403,404,409,413,415,429,503].map(status=>({status,schema:errorOutput}));
  return applyDecorators(
    Header('Content-Type',scimMedia),Header('Cache-Control','no-store'),
    ApiMediaType(scimMedia),ApiAdditionalResponse(...errors),
    ...(schema?[ApiResponse(schema)]:[]),...(hasBody?[ApiBodyMediaType(scimMedia)]:[]),
  );
}
const userResponse = userOutput.partial().extend({id:idSchema,schemas:z.array(z.string())});
const groupResponse = groupOutput.partial().extend({id:idSchema,schemas:z.array(z.string())});

@Controller('scim/v2')
@Require('directory-sync.provision')
@ApiSecurity({bearerAuth:[]})
export class ScimController {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(DirectoryRecords) private readonly records:DirectoryRecords) {}

  @Get('ServiceProviderConfig') @protocol(configSchema)
  async config(@Req() req:ActorRequest) {
    await scimSource(this.db.pool,req.actor.id);
    return serviceProviderConfig(pageSize);
  }

  @Get('ResourceTypes') @protocol(resourceTypesSchema)
  async types(@Req() req:ActorRequest) {
    await scimSource(this.db.pool,req.actor.id);
    return listDocument([resourceType('User'),resourceType('Group')]);
  }

  @Get('ResourceTypes/:scimResourceType') @UnscopedParams('scimResourceType') @protocol(resourceTypeSchema)
  async type(@Req() req:ActorRequest,@ApiParam('scimResourceType',uri) value:string) {
    await scimSource(this.db.pool,req.actor.id);
    if (value!=='User' && value!=='Group') throw missingDirectoryItem();
    return resourceType(value);
  }

  @Get('Schemas') @protocol(definitionsSchema)
  async schemas(@Req() req:ActorRequest) {
    await scimSource(this.db.pool,req.actor.id);
    return schemasDocument();
  }

  @Get('Schemas/:scimSchema') @UnscopedParams('scimSchema') @protocol(definitionSchema)
  async schema(@Req() req:ActorRequest,@ApiParam('scimSchema',uri) value:string) {
    await scimSource(this.db.pool,req.actor.id);
    const result = schemaDefinition(value);
    if (!result) throw missingDirectoryItem();
    return result;
  }

  @Get('Users') @protocol(usersPage)
  users(@Req() req:ActorRequest,@ApiQuery(listInput) query:unknown) {
    return this.list(req,'User',query);
  }

  @Get('Groups') @protocol(groupsPage)
  groups(@Req() req:ActorRequest,@ApiQuery(listInput) query:unknown) {
    return this.list(req,'Group',query);
  }

  @Post('Users/.search') @ReadOnly() @HttpCode(200) @protocol(usersPage,true)
  searchUsers(@Req() req:ActorRequest,@ApiBody(searchInput) body:unknown) {
    return this.search(req,'User',body);
  }

  @Post('Groups/.search') @ReadOnly() @HttpCode(200) @protocol(groupsPage,true)
  searchGroups(@Req() req:ActorRequest,@ApiBody(searchInput) body:unknown) {
    return this.search(req,'Group',body);
  }

  @Get('Users/:scimId') @UnscopedParams('scimId') @protocol(userResponse)
  user(@Req() req:ActorRequest,@ApiParam('scimId',idSchema) id:string,@ApiQuery(selection) query:unknown) {
    return this.get(req,'User',id,query);
  }

  @Get('Groups/:scimId') @UnscopedParams('scimId') @protocol(groupResponse)
  group(@Req() req:ActorRequest,@ApiParam('scimId',idSchema) id:string,@ApiQuery(selection) query:unknown) {
    return this.get(req,'Group',id,query);
  }

  @Post('Users') @protocol(userResponse,true)
  async createUser(@Req() req:ActorRequest,@ApiBody(userInput) body:unknown,@ApiQuery(selection) query:unknown,
    @Res({passthrough:true}) res:Response) {
    const row = await this.writeUser(req,body,query);
    res.setHeader('Location',resourceLocation('User',row.id));
    return row;
  }

  @Post('Groups') @protocol(groupResponse,true)
  async createGroup(@Req() req:ActorRequest,@ApiBody(groupInput) body:unknown,@ApiQuery(selection) query:unknown,
    @Res({passthrough:true}) res:Response) {
    const row = await this.writeGroup(req,body,query);
    res.setHeader('Location',resourceLocation('Group',row.id));
    return row;
  }

  @Put('Users/:scimId') @UnscopedParams('scimId') @protocol(userResponse,true)
  replaceUser(@Req() req:ActorRequest,@ApiParam('scimId',idSchema) id:string,@ApiBody(userInput) body:unknown,
    @ApiQuery(selection) query:unknown) {
    return this.writeUser(req,body,query,id);
  }

  @Put('Groups/:scimId') @UnscopedParams('scimId') @protocol(groupResponse,true)
  replaceGroup(@Req() req:ActorRequest,@ApiParam('scimId',idSchema) id:string,@ApiBody(groupInput) body:unknown,
    @ApiQuery(selection) query:unknown) {
    return this.writeGroup(req,body,query,id);
  }

  @Patch('Users/:scimId') @UnscopedParams('scimId') @protocol(userResponse,true)
  patchUser(@Req() req:ActorRequest,@ApiParam('scimId',idSchema) id:string,@ApiBody(patchInput) body:unknown,
    @ApiQuery(selection) query:unknown) {
    return this.writeUser(req,body,query,id,true);
  }

  @Patch('Groups/:scimId') @UnscopedParams('scimId') @protocol(groupResponse,true)
  patchGroup(@Req() req:ActorRequest,@ApiParam('scimId',idSchema) id:string,@ApiBody(patchInput) body:unknown,
    @ApiQuery(selection) query:unknown) {
    return this.writeGroup(req,body,query,id,true);
  }

  @Delete('Users/:scimId') @UnscopedParams('scimId') @HttpCode(204) @protocol()
  deleteUser(@Req() req:ActorRequest,@ApiParam('scimId',idSchema) id:string) {
    return this.mutate(req,async (tx,source)=>{
      const prior = await this.records.user(tx.client,source.id,read(idSchema,id));
      if (prior.active) await guardDeactivation(tx.client,source,[prior.id]);
      const changes = directoryChanges();
      await this.records.deactivateUser(tx,source.id,prior.id,changes,true);
      await this.records.finish(tx,changes,source.id);
      tx.publish({type:'directory-sync.user.changed',payload:{sourceId:source.id,userId:prior.id,operation:'deleted'}});
      return {id:prior.id};
    });
  }

  @Delete('Groups/:scimId') @UnscopedParams('scimId') @HttpCode(204) @protocol()
  deleteGroup(@Req() req:ActorRequest,@ApiParam('scimId',idSchema) id:string) {
    return this.mutate(req,async (tx,source)=>{
      const group = await this.records.group(tx.client,source.id,read(idSchema,id));
      const changes = directoryChanges();
      await this.changeGroupAccess(tx,source,group.id,changes,()=>this.records.removeGroup(tx,source.id,group.id,changes));
      await this.records.finish(tx,changes,source.id);
      tx.publish({type:'directory-sync.group.changed',payload:{sourceId:source.id,groupId:group.id,operation:'deleted'}});
      return {id:group.id};
    });
  }

  private async list(req:ActorRequest,resource:Resource,query:unknown) {
    const source = await scimSource(this.db.pool,req.actor.id);
    return listScimResources(this.db.pool,source.id,resource,query);
  }

  private async search(req:ActorRequest,resource:Resource,body:unknown) {
    const search = read(searchInput,body,'invalidSyntax');
    if (!search.schemas.includes(schemas.search)) throw invalid('invalidSyntax','Expected a SCIM search request');
    const {schemas:_schemas,...query} = search;
    return this.list(req,resource,query);
  }

  private async get(req:ActorRequest,resource:Resource,id:string,input:unknown) {
    const source = await scimSource(this.db.pool,req.actor.id);
    const key = read(idSchema,id);
    const query = read(selection,input);
    const row = resource==='User' ? await this.records.user(this.db.pool,source.id,key) :
      await this.records.group(this.db.pool,source.id,key);
    return readScimResource(this.db.pool,source.id,resource,row,query);
  }

  private async writeUser(req:ActorRequest,body:unknown,input:unknown,id?:string,patch=false) {
    await this.records.prepare();
    return this.mutate(req,async (tx,source)=>{
      const {client} = tx;
      const prior = id ? await this.records.user(client,source.id,read(idSchema,id)) : undefined;
      const data = userData(prior && patch?applyPatch('User',userDraft(prior),body):body);
      const changes = directoryChanges();
      const deactivating = prior?.active===true && data.active===false;
      if (deactivating) await guardDeactivation(client,source,[prior.id]);
      await scimUsername(client,source.id,data.profile.userName,prior?.id??null);
      const user = await this.records.saveUser(tx,source.id,
        {...data,externalId:data.externalId??null,active:data.active??prior?.active??true},changes,prior?.id);
      await this.records.finish(tx,changes,source.id);
      if (!prior || user.changedAt.valueOf()!==prior.changedAt.valueOf())
        tx.publish({type:'directory-sync.user.changed',payload:{sourceId:source.id,userId:user.id,
          operation:!prior?'created':deactivating?'deactivated':'updated'}});
      return readScimResource(client,source.id,'User',user,read(selection,input));
    });
  }

  private writeGroup(req:ActorRequest,body:unknown,input:unknown,id?:string,patch=false) {
    return this.mutate(req,async (tx,source)=>{
      const {client} = tx;
      const prior = id ? await this.records.group(client,source.id,read(idSchema,id)) : undefined;
      const members = prior && patch ? await this.records.members(client,prior.id) : [];
      const draft = read(groupInput,prior && patch ? applyPatch('Group',groupDraft(prior,members.map(member=>({
        value:member.id,type:member.type,
      }))),body) : body);
      const changes = directoryChanges();
      const group = await this.records.saveGroup(tx,source.id,{name:draft.displayName,externalId:draft.externalId??null},prior?.id);
      const next = await scimMembers(client,source.id,draft.members??[]);
      const replace = () => this.records.replaceMembers(tx,source.id,group.id,next,changes);
      if (prior) await this.changeGroupAccess(tx,source,group.id,changes,replace);
      else await replace();
      await this.records.finish(tx,changes,source.id);
      const updated = await this.records.group(client,source.id,group.id);
      if (!prior || updated.changedAt.valueOf()!==prior.changedAt.valueOf())
        tx.publish({type:'directory-sync.group.changed',payload:{sourceId:source.id,groupId:group.id,operation:prior?'updated':'created'}});
      return readScimResource(client,source.id,'Group',updated,read(selection,input));
    });
  }

  private async changeGroupAccess(tx:Transaction,source:Source,groupId:string,changes:DirectoryChanges,write:()=>Promise<void>) {
    const {client} = tx;
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('directory-sync.group-edges'))`);
    const admitted = await groupProductUsers(client,groupId);
    const managed = await this.access.projectsManagedBy(client,admitted);
    await write();
    const lost = await lostProductUsers(client,admitted);
    if (!lost.length) return;
    await guardDeactivation(client,source,lost);
    for (const project of managed) changes.projects.add(project);
  }

  private mutate<T>(req:ActorRequest,work:(tx:Transaction,source:Source)=>Promise<T>) {
    return this.db.transaction(async tx=>{
      await this.access.lockPermissionChanges(tx.client);
      const source = await scimSource(tx.client,req.actor.id,true);
      await requireLiveAccountActor(tx.client,this.access,req.actor,'directory-sync.provision');
      try {
        return await work(tx,source);
      } catch(error) {
        if (error instanceof DirectoryNameConflict)
          throw invalid('uniqueness','A directory resource already uses this name',409);
        throw error;
      }
    });
  }
}
