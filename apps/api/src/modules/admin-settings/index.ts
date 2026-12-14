import {Controller, Get, Header, HttpCode, Inject, Module, Patch, Post, Put, Req, Res} from '@nestjs/common';
import {
  siteBannerReceiptSchema, siteBannerSchema, siteOnboardingPromptSchema, siteOnboardingReceiptSchema, siteSettingsPatchSchema,
  siteSettingsPublicSchema, siteSettingsSchema,
} from '@taskcup/shared';
import type {Request, Response} from 'express';
import {parse, Public, Require, SessionOnly, type ActorRequest} from '../../core';
import {chargeRead, ManualReadQuota} from '../../core/api-admission';
import {ApiAdditionalResponse, ApiBody, ApiResponse} from '../../core/api-schema';
import {featureModule as CustomFieldsModule} from '../customfields';
import {AdminSettingsAnalytics, AdminSettingsAnalyticsController} from './analytics';
import {AdminSettings} from './settings';
import {prepareBanner} from './banner';
import {AdminOnboarding} from './onboarding';
import {ProjectKeyPolicyController} from './project-keys';
import {OnboardingAssets} from './onboarding-media';
import {AdminOnboardingController, ProfileOnboardingController} from './onboarding-routes';
import {LanguagePacks, LanguagePacksController} from './language-packs';
import {SystemFieldLabelController} from './system-field-labels';

@Controller()
class AdminSettingsController {
  constructor(@Inject(AdminSettings) private readonly settings: AdminSettings) {}

  @Get('site/settings') @Public() @Header('Cache-Control', 'private, no-store') @ApiResponse(siteSettingsPublicSchema)
  publicSettings(@Req() req: Request) {return this.settings.forSite(req.get('cookie'));}

  @Get('admin/settings') @Require('admin-settings.manage') @Header('Cache-Control', 'no-store') @ApiResponse(siteSettingsSchema)
  read() {return this.settings.read();}

  @Patch('admin/settings') @Require('admin-settings.manage') @ApiResponse(siteSettingsSchema) @ApiAdditionalResponse(409,503)
  update(@ApiBody(siteSettingsPatchSchema) body: unknown) {return this.settings.save(parse(siteSettingsPatchSchema, body));}

  @Post('admin/settings/banner/preview') @Require('admin-settings.manage') @HttpCode(200)
  @Header('Cache-Control','no-store') @ApiResponse(siteBannerSchema)
  previewBanner(@ApiBody(siteBannerSchema) body: unknown) {return prepareBanner(parse(siteBannerSchema,body));}

  @Put('profile/site-announcement') @Require('account.self') @SessionOnly()
  @HttpCode(204) @ApiAdditionalResponse(409)
  dismissBanner(@Req() req: ActorRequest, @ApiBody(siteBannerReceiptSchema) body: unknown) {
    return this.settings.dismissBanner(req.actor.id,parse(siteBannerReceiptSchema,body).revision);
  }

  @Get('profile/site-onboarding') @Require('account.self') @SessionOnly()
  @ManualReadQuota()
  @Header('Cache-Control', 'no-store') @ApiResponse(siteOnboardingPromptSchema)
  async onboarding(@Req() req: ActorRequest, @Res() res: Response) {
    res.json(await chargeRead(req,()=>this.settings.onboarding(req.actor.id)));
  }

  @Put('profile/site-onboarding') @Require('account.self') @SessionOnly()
  @HttpCode(204) @ApiAdditionalResponse(409)
  acknowledge(@Req() req: ActorRequest, @ApiBody(siteOnboardingReceiptSchema) body: unknown) {
    return this.settings.acknowledgeOnboarding(req.actor.id, parse(siteOnboardingReceiptSchema, body).version);
  }
}

@Module({
  imports: [CustomFieldsModule],
  controllers: [AdminSettingsController, AdminSettingsAnalyticsController, AdminOnboardingController, ProfileOnboardingController,
    ProjectKeyPolicyController, LanguagePacksController, SystemFieldLabelController],
  providers: [AdminSettings, AdminSettingsAnalytics, AdminOnboarding, OnboardingAssets, LanguagePacks],
})
export class AdminSettingsModule {}
export {AdminSettingsModule as featureModule};
