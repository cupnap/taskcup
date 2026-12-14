import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {urlCheck} from '../../validation';
import {timeZoneSchema} from '../identity/schemas';
import {onboardingStep, siteText, siteVersionSchema} from './validation';
import {projectKeyPolicySchema} from './project-keys';
import {localeSchema, regionalFormatsSchema} from '../localization/schemas';
import {indexingLanguageSchema} from '../localization/search-index';

const asset = z.string().max(32000).regex(/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/).nullable();
const link = z.string().check(urlCheck).max(2048).refine(value => {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
      !url.search && !url.hash && url.pathname === '/' && !/[?#]/.test(value);
  } catch {
    return false;
  }
});
export const siteAppearanceSchema = z.object({
  accent: z.string().regex(/^#[a-fA-F0-9]{6}$/).nullable(),
  logo: asset,
  favicon: asset,
}).strict();
export const siteBannerSchema = z.object({
  audience: z.enum(['everyone','signed-in']),
  message: siteText(4000),
  format: z.enum(['text','html']).optional(),
  dismissible: z.boolean().optional(),
}).strict();
export const siteBannerReceiptSchema = z.object({revision:siteVersionSchema}).strict();
export type SiteBanner = z.infer<typeof siteBannerSchema>;
export const siteFeaturesSchema = z.object({
  voting: z.boolean(),
  watching: z.boolean(),
  unassigned: z.boolean(),
  subtasks: z.boolean(),
  links: z.boolean(),
  attachments: z.boolean(),
}).strict();
export const siteUserDefaultsSchema = z.object({
  emailFormat: z.enum(['html','text']),
  notifyOwnChanges: z.boolean(),
  shareByDefault: z.boolean(),
}).strict();
export const siteAdvancedSchema = z.object({
  ...projectKeyPolicySchema.shape,
  attachmentMaxMiB: taskcupNumber().int().min(1).max(100).nullable(),
}).strict();
export const siteOnboardingSchema = onboardingStep.extend({steps: z.array(onboardingStep).max(2).optional()});
export const siteSettingsSchema = z.object({
  version: siteVersionSchema,
  name: siteText(120),
  mode: z.enum(['public','private']),
  baseUrl: link,
  language: localeSchema,
  indexingLanguage: indexingLanguageSchema.optional(),
  timeZone: timeZoneSchema,
  regionalFormats: regionalFormatsSchema,
  banner: siteBannerSchema.nullable(),
  appearance: siteAppearanceSchema,
  features: siteFeaturesSchema,
  defaults: siteUserDefaultsSchema,
  advanced: siteAdvancedSchema,
  onboarding: siteOnboardingSchema.nullable(),
}).strict();
export const siteSettingsPatchSchema = siteSettingsSchema.omit({version: true}).partial()
  .extend({version: siteVersionSchema}).refine(({version: _version, ...changes}) => Object.keys(changes).length > 0);
export const siteSettingsPublicSchema = siteSettingsSchema.pick({
  version: true, name: true, language: true, timeZone: true, regionalFormats: true, banner: true, appearance: true, features: true,
}).extend({
  shareByDefault: z.boolean(), bannerRevision: siteVersionSchema.optional(),
  installedLanguages: z.array(localeSchema),
  languagePacksVersion: taskcupNumber().int().positive(),
});
export const siteOnboardingPromptSchema = siteOnboardingSchema.extend({version: siteVersionSchema}).nullable();
export const siteOnboardingReceiptSchema = z.object({version: siteVersionSchema}).strict();

export type SiteSettings = z.infer<typeof siteSettingsSchema>;
export type SiteSettingsPatch = z.infer<typeof siteSettingsPatchSchema>;
export type SiteSettingsPublic = z.infer<typeof siteSettingsPublicSchema>;
export type SiteOnboardingPrompt = z.infer<typeof siteOnboardingPromptSchema>;
export type SiteFeature = keyof SiteSettings['features'];

export {siteVersionSchema} from './validation';
export * from './analytics';

export * from './onboarding';
export * from './project-keys';
