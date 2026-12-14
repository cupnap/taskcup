import {Controller, Delete, Get, Header, HttpCode, Inject, Post, Put, Req, Res, UploadedFile, UseInterceptors, applyDecorators} from '@nestjs/common';
import {FileInterceptor} from '@nestjs/platform-express';
import {taskcupPipeline, taskcupCoercedNumber,
  idSchema, onboardingAssetLimit, onboardingAssignmentSchema, onboardingAudienceOptionsSchema,
  onboardingCampaignSchema, onboardingEditSchema, onboardingMediaPageSchema, onboardingMediaSchema,
  onboardingPageSchema, onboardingProgressSchema, onboardingPublicationSchema, onboardingRecordSchema, pageSchema,
} from '@taskcup/shared';
import type {Response} from 'express';
import {z} from 'zod';
import {Require, SessionOnly, UnscopedParams, parse, type ActorRequest} from '../../core';
import {chargeRead, FixedReadQuota, ManualReadQuota} from '../../core/api-admission';
import {ApiAdditionalResponse, ApiBody, ApiMediaType, ApiParam, ApiQuery, ApiResponse, ApiUpload} from '../../core/api-schema';
import {AdminOnboarding} from './onboarding';
import {OnboardingAssets, type OnboardingUpload} from './onboarding-media';

const empty = z.object({}).strict();
const revisionQuery = z.object({revision:taskcupPipeline(z.string().regex(/^\d{1,10}$/).pipe(taskcupCoercedNumber<string>().int().min(1).max(2147483647)))}).strict();
const mediaResponse = () => applyDecorators(
  ApiMediaType('application/octet-stream'),ApiAdditionalResponse(206,416),
  FixedReadQuota('One onboarding asset by id, including byte ranges'),
  Header('X-Content-Type-Options','nosniff'),Header('Cache-Control','private, no-store'),
  Header('Content-Security-Policy',"default-src 'none'; sandbox"),
);

@Controller('admin/settings/onboarding')
@Require('admin-settings.manage')
export class AdminOnboardingController {
  constructor(@Inject(AdminOnboarding) private readonly onboarding: AdminOnboarding,
    @Inject(OnboardingAssets) private readonly assets: OnboardingAssets) {}

  @Get() @Header('Cache-Control','no-store') @ApiResponse(onboardingPageSchema)
  list(@ApiQuery(pageSchema) input: unknown) {
    return this.onboarding.list(parse(pageSchema,input));
  }

  @Post() @ApiResponse(onboardingRecordSchema)
  create(@ApiBody(onboardingCampaignSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.onboarding.create(parse(onboardingCampaignSchema,body));
  }

  @Get('audiences') @Header('Cache-Control','no-store') @ApiResponse(onboardingAudienceOptionsSchema)
  audiences(@ApiQuery(pageSchema) input: unknown) {
    return this.onboarding.audienceOptions(parse(pageSchema,input));
  }

  @Get(':campaignId') @Header('Cache-Control','no-store') @UnscopedParams('campaignId') @ApiResponse(onboardingRecordSchema)
  read(@ApiParam('campaignId',idSchema) id: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.onboarding.read(parse(idSchema,id));
  }

  @Put(':campaignId') @UnscopedParams('campaignId') @ApiResponse(onboardingRecordSchema) @ApiAdditionalResponse(409)
  edit(@ApiParam('campaignId',idSchema) id: unknown, @ApiBody(onboardingEditSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.onboarding.edit(parse(idSchema,id),parse(onboardingEditSchema,body));
  }

  @Put(':campaignId/publication') @UnscopedParams('campaignId') @ApiResponse(onboardingRecordSchema) @ApiAdditionalResponse(409)
  publication(@ApiParam('campaignId',idSchema) id: unknown, @ApiBody(onboardingPublicationSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    const {revision,published} = parse(onboardingPublicationSchema,body);
    return this.onboarding.publication(parse(idSchema,id),revision,published);
  }

  @Delete(':campaignId') @UnscopedParams('campaignId') @HttpCode(204) @ApiAdditionalResponse(409)
  remove(@ApiParam('campaignId',idSchema) id: unknown, @ApiQuery(revisionQuery) query: unknown) {
    return this.onboarding.remove(parse(idSchema,id),parse(revisionQuery,query).revision);
  }

  @Get(':campaignId/assets') @Header('Cache-Control','no-store') @UnscopedParams('campaignId') @ApiResponse(onboardingMediaPageSchema)
  listAssets(@ApiParam('campaignId',idSchema) id: unknown, @ApiQuery(pageSchema) query: unknown) {
    return this.assets.list(parse(idSchema,id),parse(pageSchema,query));
  }

  @Post(':campaignId/assets') @UnscopedParams('campaignId') @ApiUpload('file')
  @UseInterceptors(FileInterceptor('file',{limits:{fileSize:onboardingAssetLimit+1,files:1,fields:0}}))
  @ApiResponse(onboardingMediaSchema) @ApiAdditionalResponse(409,413)
  upload(@ApiParam('campaignId',idSchema) id: unknown, @UploadedFile() file: OnboardingUpload|undefined,
    @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.assets.upload(parse(idSchema,id),file);
  }

  @Get(':campaignId/assets/:assetId') @UnscopedParams('campaignId','assetId') @mediaResponse()
  download(@ApiParam('campaignId',idSchema) id: unknown, @ApiParam('assetId',idSchema) asset: unknown,
    @Req() req: ActorRequest, @Res({passthrough:true}) res: Response, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.assets.read(null,parse(idSchema,id),parse(idSchema,asset),req.get('range'),res);
  }

  @Delete(':campaignId/assets/:assetId') @UnscopedParams('campaignId','assetId') @HttpCode(204) @ApiAdditionalResponse(409)
  deleteAsset(@ApiParam('campaignId',idSchema) id: unknown, @ApiParam('assetId',idSchema) asset: unknown,
    @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.assets.remove(parse(idSchema,id),parse(idSchema,asset));
  }
}

@Controller('profile/custom-onboarding')
@Require('account.self') @SessionOnly()
export class ProfileOnboardingController {
  constructor(@Inject(AdminOnboarding) private readonly onboarding: AdminOnboarding,
    @Inject(OnboardingAssets) private readonly assets: OnboardingAssets) {}

  @Get() @Header('Cache-Control','no-store') @ApiResponse(onboardingAssignmentSchema)
  @ManualReadQuota()
  async assignment(@Req() req: ActorRequest,@Res() res: Response,@ApiQuery(empty) query: unknown) {
    parse(empty,query);
    res.json(await chargeRead(req,()=>this.onboarding.assignment(req.actor.id)));
  }

  @Put(':campaignId') @UnscopedParams('campaignId') @HttpCode(204) @ApiAdditionalResponse(409)
  progress(@Req() req: ActorRequest, @ApiParam('campaignId',idSchema) id: unknown,
    @ApiBody(onboardingProgressSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    const {revision,status} = parse(onboardingProgressSchema,body);
    return this.onboarding.progress(req.actor.id,parse(idSchema,id),revision,status);
  }

  @Get(':campaignId/assets/:assetId') @UnscopedParams('campaignId','assetId') @mediaResponse()
  download(@Req() req: ActorRequest, @ApiParam('campaignId',idSchema) id: unknown, @ApiParam('assetId',idSchema) asset: unknown,
    @Res({passthrough:true}) res: Response, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.assets.read(req.actor.id,parse(idSchema,id),parse(idSchema,asset),req.get('range'),res);
  }
}
