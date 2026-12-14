import {Controller, Delete, Get, Header, HttpCode, Inject, Module, Post, Req} from '@nestjs/common';
import {
  acceptSchema, accessRequestDecisionSchema, accessRequestMentionSchema, accessRequestMentionSearchSchema,
  accessRequestPageSchema, accessRequestReceivedSchema, accessRequestResourceSchema, accessRequestSchema, captchaChallengeSchema,
  captchaRequestSchema, directoryInviteSchema, idSchema,
  invitationAvailabilitySchema, invitationImportResultSchema, invitationImportSchema, invitationLinkSchema, invitationResultSchema,
  inviteSchema, pageResultSchema, siteAccessRequestSchema,
} from '@taskcup/shared';
import {z} from 'zod';
import {ApiAdditionalResponse, ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {parse, Public, Require, SessionOnly, UnscopedParams, type ActorRequest} from '../../core';
import {IssueScopeErrors} from '../issues';
import {featureModule as MailModule} from '../mail';
import {featureModule as MembersModule} from '../members';
import {AccountLinks} from './links';
import {AccessRequests} from './requests';
import {RequestRetention} from './retention';
import {RequestNotices} from './notices';

const reissueInput = z.object({delivery:z.enum(['link','email']).optional()}).strict();

@Controller()
class LinksController {
  constructor(@Inject(AccountLinks) private readonly links: AccountLinks) {}

  @Require('permission-directory.users.admin') @Post('invites') @ApiResponse(invitationResultSchema)
  invite(@Req() req: ActorRequest, @ApiBody(directoryInviteSchema) body: unknown) {
    return this.links.invite(req.actor,body);
  }

  @Require('permission-directory.users.admin') @Post('invites/import') @ApiResponse(invitationImportResultSchema)
  import(@Req() req: ActorRequest, @ApiBody(invitationImportSchema) body: unknown) {
    return this.links.import(req.actor,body);
  }

  @UnscopedParams('id')
  @SessionOnly()
  @Require('admin.users.manage')
  @Post('invites/:id/reissue') @ApiResponse(invitationResultSchema)
  reissue(@Req() req: ActorRequest, @ApiParam('id',idSchema) id: string, @ApiBody(reissueInput) body: unknown) {
    return this.links.reissue(req.actor,id,parse(reissueInput,body ?? {}).delivery);
  }

  @UnscopedParams('id')
  @SessionOnly()
  @Require('admin.users.manage')
  @Delete('invites/:id')
  @HttpCode(204)
  revoke(@Req() req: ActorRequest, @ApiParam('id',idSchema) id: string) {
    return this.links.revoke(req.actor,id);
  }

  @UnscopedParams('id')
  @SessionOnly()
  @Require('admin.users.manage')
  @Post('users/:id/reset') @ApiResponse(invitationLinkSchema)
  reset(@Req() req: ActorRequest, @ApiParam('id',idSchema) id: string) {
    return this.links.reset(req.actor,id);
  }

  @Public() @SessionOnly() @Post('invites/accept') @HttpCode(204)
  accept(@ApiBody(acceptSchema) body: unknown) {
    return this.links.consume('invite',body);
  }

  @Public() @SessionOnly() @Post('auth/reset') @HttpCode(204)
  acceptReset(@ApiBody(acceptSchema) body: unknown) {
    return this.links.consume('reset',body);
  }
}

@SessionOnly()
@Controller()
class SiteRequestsController {
  constructor(@Inject(AccessRequests) private readonly requests: AccessRequests) {}

  @Require('access-requests.submit') @Get('invites/availability') @ApiResponse(invitationAvailabilitySchema)
  availability(@Req() req: ActorRequest) {
    return this.requests.availability(req.actor);
  }

  @Require('access-requests.submit') @Post('invites/request') @HttpCode(202) @ApiResponse(accessRequestReceivedSchema)
  invite(@Req() req: ActorRequest, @ApiBody(inviteSchema) body: unknown) {
    return this.requests.invitation(req.actor,body);
  }

  @Public() @Get('access-requests/availability') @Header('Cache-Control','no-store') @ApiResponse(invitationAvailabilitySchema)
  siteAvailability() {
    return this.requests.siteAvailability();
  }

  @Public() @Post('access-requests/captcha') @Header('Cache-Control','no-store')
  @ApiResponse(captchaChallengeSchema) @ApiAdditionalResponse(429)
  siteCaptcha(@Req() req: ActorRequest, @ApiBody(captchaRequestSchema) body: unknown) {
    return this.requests.siteChallenge(req,body);
  }

  @Public() @Post('access-requests') @HttpCode(202) @ApiResponse(accessRequestReceivedSchema) @ApiAdditionalResponse(429)
  site(@Req() req: ActorRequest, @ApiBody(siteAccessRequestSchema) body: unknown) {
    return this.requests.site(req,body);
  }

  @Require('access-requests.submit') @Post('access-requests/resource') @HttpCode(202) @ApiResponse(accessRequestReceivedSchema)
  resource(@Req() req: ActorRequest, @ApiBody(accessRequestResourceSchema) body: unknown) {
    return this.requests.resource(req.actor,body);
  }
}

@Controller('access-requests')
@Require('permission-directory.users.admin')
class SiteAccessReviewController {
  constructor(@Inject(AccessRequests) private readonly requests: AccessRequests) {}

  @Get() @ApiResponse(pageResultSchema(accessRequestSchema))
  list(@Req() req: ActorRequest, @ApiQuery(accessRequestPageSchema) query: unknown) {
    return this.requests.list(req.actor,query);
  }

  @UnscopedParams('requestId') @Post(':requestId/decision') @HttpCode(200) @ApiResponse(accessRequestSchema)
  decide(@Req() req: ActorRequest, @ApiParam('requestId',idSchema) id: string, @ApiBody(accessRequestDecisionSchema) body: unknown) {
    return this.requests.decide(req.actor,id,body);
  }
}

@Controller('projects/:projectId/access-requests')
@Require('project.members.manage','projectId')
class ProjectAccessReviewController {
  constructor(@Inject(AccessRequests) private readonly requests: AccessRequests) {}

  @Get() @ApiResponse(pageResultSchema(accessRequestSchema))
  list(@Req() req: ActorRequest, @ApiParam('projectId',idSchema) projectId: string, @ApiQuery(accessRequestPageSchema) query: unknown) {
    return this.requests.list(req.actor,query,projectId);
  }

  @UnscopedParams('requestId') @Post(':requestId/decision') @HttpCode(200) @ApiResponse(accessRequestSchema)
  decide(
    @Req() req: ActorRequest, @ApiParam('projectId',idSchema) projectId: string,
    @ApiParam('requestId',idSchema) id: string, @ApiBody(accessRequestDecisionSchema) body: unknown,
  ) {
    return this.requests.decide(req.actor,id,body,projectId);
  }
}

@Controller('issues/:issueKey/mention-access')
@IssueScopeErrors()
@Require('issue.view','issueKey')
class MentionAccessRequestsController {
  constructor(@Inject(AccessRequests) private readonly requests: AccessRequests) {}

  @Get('candidates') @ApiResponse(pageResultSchema(z.object({id:idSchema,name:z.string()})))
  candidates(@Req() req: ActorRequest, @ApiQuery(accessRequestMentionSearchSchema) query: unknown) {
    return this.requests.searchMentions(req.actor,{projectId:req.scope!.projectId!,issueId:req.scope!.issueId!},query);
  }

  @Post() @HttpCode(202) @ApiResponse(accessRequestReceivedSchema)
  mention(@Req() req: ActorRequest, @ApiBody(accessRequestMentionSchema) body: unknown) {
    return this.requests.mention(req.actor,{projectId:req.scope!.projectId!,issueId:req.scope!.issueId!},body);
  }
}

@Module({
  imports:[MailModule,MembersModule],
  controllers:[LinksController,SiteRequestsController,SiteAccessReviewController,ProjectAccessReviewController,MentionAccessRequestsController],
  providers:[AccountLinks,AccessRequests,RequestRetention,RequestNotices],
  exports:[AccountLinks],
})
export class InvitesModule {}
export {InvitesModule as featureModule};
export {AccountLinks};
