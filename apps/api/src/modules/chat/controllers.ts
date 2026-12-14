import {Controller,Delete,Get,Header,HttpCode,Inject,Param,Post,Put,Req} from '@nestjs/common';
import {z} from 'zod';
import {
  chatChannelSchema,chatInstallationCreateSchema,chatInstallationSchema,chatLinkPreferencesSchema,
  chatLinkProofSchema,chatLinkSchema,chatSubscriptionCreateSchema,chatSubscriptionInputSchema,chatSubscriptionSchema,idSchema,pageResultSchema,pageSchema,
} from '@taskcup/shared';
import {parse,Require,SessionOnly,UnscopedParams,type ActorRequest} from '../../core';
import {ApiBody,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {ChatDirectory} from './directory';
import {ChatSubscriptions} from './subscriptions';

const empty=z.object({}).strict();

@Controller('admin/chat/installations')
@Require('chat.admin')
export class ChatAdministration {
  constructor(@Inject(ChatDirectory) private readonly directory:ChatDirectory) {}

  @Get()
  @Header('Cache-Control','no-store')
  @ApiResponse(pageResultSchema(chatInstallationSchema))
  list(@ApiQuery(pageSchema) query:unknown) {
    return this.directory.installations(parse(pageSchema,query));
  }

  @Post()
  @Header('Cache-Control','no-store')
  @ApiResponse(chatInstallationSchema)
  create(@ApiBody(chatInstallationCreateSchema) body:unknown) {
    return this.directory.create(parse(chatInstallationCreateSchema,body));
  }

  @Delete(':chatInstallationId')
  @UnscopedParams('chatInstallationId')
  @HttpCode(204)
  @Header('Cache-Control','no-store')
  @ApiResponse(z.void())
  remove(@ApiParam('chatInstallationId',idSchema) id:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.directory.remove(parse(idSchema,id));
  }
}

@Controller('chat/links')
@Require('chat.link')
@SessionOnly()
export class ChatProfile {
  constructor(@Inject(ChatDirectory) private readonly directory:ChatDirectory) {}

  @Get()
  @Header('Cache-Control','no-store')
  @ApiResponse(pageResultSchema(chatLinkSchema))
  list(@Req() req:ActorRequest,@ApiQuery(pageSchema) query:unknown) {
    return this.directory.links(req.actor,parse(pageSchema,query));
  }

  @Post()
  @Header('Cache-Control','no-store')
  @ApiResponse(chatLinkSchema)
  link(@Req() req:ActorRequest,@ApiBody(chatLinkProofSchema) body:unknown) {
    return this.directory.link(req.actor,parse(chatLinkProofSchema,body).code);
  }

  @Put(':chatLinkId')
  @UnscopedParams('chatLinkId')
  @Header('Cache-Control','no-store')
  @ApiResponse(chatLinkSchema)
  update(@Req() req:ActorRequest,@ApiParam('chatLinkId',idSchema) id:unknown,@ApiBody(chatLinkPreferencesSchema) body:unknown) {
    return this.directory.updateLink(req.actor,parse(idSchema,id),parse(chatLinkPreferencesSchema,body));
  }

  @Delete(':chatLinkId')
  @UnscopedParams('chatLinkId')
  @HttpCode(204)
  @Header('Cache-Control','no-store')
  @ApiResponse(z.void())
  remove(@Req() req:ActorRequest,@ApiParam('chatLinkId',idSchema) id:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.directory.removeLink(req.actor,parse(idSchema,id));
  }
}

@Controller('projects/:projectId/chat')
@Require('chat.manage','projectId')
export class ChatProjectSettings {
  constructor(@Inject(ChatSubscriptions) private readonly subscriptions:ChatSubscriptions) {}

  @Get('channels')
  @Header('Cache-Control','no-store')
  @ApiResponse(pageResultSchema(chatChannelSchema))
  channels(@Param('projectId') projectId:string,@ApiQuery(pageSchema) input:unknown) {
    return this.subscriptions.channels(projectId,parse(pageSchema,input));
  }

  @Get('subscriptions')
  @Header('Cache-Control','no-store')
  @ApiResponse(pageResultSchema(chatSubscriptionSchema))
  list(@Param('projectId') projectId:string,@ApiQuery(pageSchema) query:unknown) {
    return this.subscriptions.list(projectId,parse(pageSchema,query));
  }

  @Post('subscriptions')
  @Header('Cache-Control','no-store')
  @ApiResponse(chatSubscriptionSchema)
  create(@Req() req:ActorRequest,@Param('projectId') projectId:string,@ApiBody(chatSubscriptionCreateSchema) body:unknown) {
    const {channelId,events,query}=parse(chatSubscriptionCreateSchema,body);
    return this.subscriptions.save(req.actor,projectId,{channelId,events,query});
  }

  @Put('subscriptions/:chatSubscriptionId')
  @UnscopedParams('chatSubscriptionId')
  @Header('Cache-Control','no-store')
  @ApiResponse(chatSubscriptionSchema)
  update(@Req() req:ActorRequest,@Param('projectId') projectId:string,@ApiParam('chatSubscriptionId',idSchema) id:unknown,
    @ApiBody(chatSubscriptionInputSchema) body:unknown) {
    return this.subscriptions.save(req.actor,projectId,parse(chatSubscriptionInputSchema,body),parse(idSchema,id));
  }

  @Delete('subscriptions/:chatSubscriptionId')
  @UnscopedParams('chatSubscriptionId')
  @HttpCode(204)
  @Header('Cache-Control','no-store')
  @ApiResponse(z.void())
  remove(@Req() req:ActorRequest,@Param('projectId') projectId:string,@ApiParam('chatSubscriptionId',idSchema) id:unknown,
    @ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.subscriptions.remove(req.actor,projectId,parse(idSchema,id));
  }
}
