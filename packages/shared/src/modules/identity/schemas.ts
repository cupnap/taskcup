import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import {dateTimeCheck} from '../../validation';
import { emailSchema, idSchema, nameSchema, passwordSchema } from '../../common';
import {localeSchema, regionalFormatsSchema, regionalFormatsVersionSchema} from '../localization/schemas';
export const timeZoneSchema = z.string().min(1).max(100).regex(/^[A-Za-z][A-Za-z0-9_+/.-]*$/).refine(zone => {
  try {
    new Intl.DateTimeFormat('en', {timeZone:zone});
    return true;
  } catch {
    return false;
  }
});
export const captchaSchema = z.object({challenge: z.string().min(1).max(256), nonce: taskcupNumber().int().min(0).max(0xffffffff)}).strict();
export const loginSchema = z
  .object({
    email: emailSchema, password: z.string().min(1).max(256), timeZone: timeZoneSchema.optional(),
    remember: z.boolean().optional(),
    captcha: captchaSchema.optional(),
  })
  .strict();
export const setupSchema = z
  .object({ email: emailSchema, name: nameSchema, password: passwordSchema, language: localeSchema.optional() })
  .strict();
export const tokenSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const webSetupSchema = setupSchema.extend({setupCode: tokenSchema});
export const acceptSchema = z
  .object({ token: tokenSchema, password: passwordSchema })
  .strict();
export const inviteSchema = z
  .object({ email: emailSchema, name: nameSchema })
  .strict();
export const userPatchSchema = z
  .object({ active: z.boolean().optional(), sysadmin: z.boolean().optional() })
  .strict()
  .refine((v) => Object.keys(v).length > 0);
export const managedProfilePatchSchema = z.object({
  name: nameSchema.optional(),
  email: emailSchema.optional(),
}).strict().refine(value => Object.keys(value).length > 0);
export const accountDeletionSchema = z.object({deletionAt: z.string().check(dateTimeCheck)}).strict();
export const identityAccountOperationSchema = z.enum([
  'profile-updated', 'state-updated', 'auto-deactivated', 'deletion-scheduled', 'deletion-cancelled', 'deleted',
]);
export const emailVisibilitySchema = z.enum(['visible', 'masked', 'hidden']);
export const profileVisibilitySchema = z.enum(['public', 'private']);
const avatarSchema = z.string().max(90000)
  .regex(/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/)
  .refine(value => (value.length - value.indexOf(',') - 1) % 4 === 0);
export const profileSchema = z
  .object({
    name: nameSchema,
    language: localeSchema.nullable(),
    timeZone: timeZoneSchema.nullable().optional(),
    theme: z.enum(['system', 'light', 'dark']),
    jobTitle: z.string().trim().max(120).regex(/^[^\0]*$/).optional(),
    avatar: avatarSchema.nullable().optional(),
    emailVisibility: emailVisibilitySchema.optional(),
    profileVisibility: profileVisibilitySchema.optional(),
    regionalFormats: regionalFormatsSchema.nullable().optional(),
    regionalFormatsVersion: regionalFormatsVersionSchema.optional(),
    keyboardShortcuts: z.boolean().optional().describe('Single-key and sequence shortcuts; Ctrl/Cmd+K stays available'),
    increasedContrast: z.boolean().optional().describe('Stronger text, border and focus contrast in the chosen theme'),
  })
  .strict();
export const legacyKeyboardPreferencesSchema = z.object({
  keyboardShortcuts: z.literal(false).optional(),
  increasedContrast: z.literal(true).optional(),
}).strict().refine(value => Object.keys(value).length > 0);
export const profilePatchSchema = profileSchema.partial().extend({
  legacyKeyboardPreferences: legacyKeyboardPreferencesSchema.optional()
    .describe('Import browser preferences only for settings that have not been set on the account'),
}).strict()
  .refine(value => Object.keys(value).length > 0, 'Specify at least one profile field')
  .refine(value => !value.legacyKeyboardPreferences ||
    (value.keyboardShortcuts === undefined && value.increasedContrast === undefined),
  'Import and explicit keyboard preferences must be sent separately');
export const accountPreferencesSchema = profileSchema
  .pick({theme: true, language: true, keyboardShortcuts: true, increasedContrast: true})
  .required().extend({language: localeSchema, timeZone: z.string()}).strict();
export const accountPreferencesPatchSchema = accountPreferencesSchema.omit({timeZone: true}).partial().strict()
  .refine(value => Object.keys(value).length > 0, 'Specify at least one preference');
export type AccountPreferences = z.infer<typeof accountPreferencesSchema>;
export const passwordChangeSchema = z
  .object({
    currentPassword: z.string().min(1).max(256),
    password: passwordSchema,
  })
  .strict();
export type User = Omit<z.infer<typeof profileSchema>, 'timeZone' | 'language'> & {
  language: z.infer<typeof localeSchema>;
  languageInherited?: boolean;
  timeZone?: string;
  timeZoneInherited?: boolean;
  id: string;
  email: string;
  active: boolean;
  status: 'active' | 'inactive' | 'invited';
  sysadmin: boolean;
  serviceAccount?: boolean;
  actions?: import('../../access').Action[];
  deletionAt?: string | null;
  lastLoginAt?: string | null;
  lastActiveAt?: string | null;
};
const accountViewSchema = profileSchema.extend({
  language: localeSchema,
  id: idSchema, email: emailSchema, active: z.boolean(), status: z.enum(['active', 'inactive', 'invited']),
  sysadmin: z.boolean(), serviceAccount: z.boolean(), keyboardShortcuts: z.boolean(), increasedContrast: z.boolean(),
});
export const ownProfileSchema = accountViewSchema.extend({
  actions: z.array(z.string()),
  languageInherited: z.boolean().optional(),
  timeZoneInherited: z.boolean().optional(),
  regionalFormats: regionalFormatsSchema.nullable(),
  regionalFormatsVersion: regionalFormatsVersionSchema,
}).strict();
export const managedAccountSchema = accountViewSchema.omit({avatar: true, regionalFormats: true, regionalFormatsVersion: true}).extend({
  deletionAt: z.string().check(dateTimeCheck).nullable(),
  lastLoginAt: z.string().check(dateTimeCheck).nullable(),
  lastActiveAt: z.string().check(dateTimeCheck).nullable(),
}).strict();
export const directoryPolicySchema = z.object({
  inactiveDays: taskcupNumber().int().min(0).max(3650),
  invitationMode: z.enum(['administrators', 'approval', 'everyone']),
  allowSiteAccessRequests: z.boolean(),
  emailVisibility: z.enum(['individual', 'masked', 'hidden']),
  profileVisibility: z.enum(['individual', 'private']),
}).strict();
export const directoryPolicyPatchSchema = directoryPolicySchema
  .extend({allowSiteAccessRequests: z.boolean().nullable().describe('Use null to follow the registration policy')})
  .partial().refine(value => Object.keys(value).length > 0);
export type DirectoryPolicy = z.infer<typeof directoryPolicySchema>;

export const projectPersonSchema = z.object({
  id: idSchema,
  name: nameSchema,
  avatar: avatarSchema.optional(),
  jobTitle: z.string().optional(),
  email: z.string().optional(),
}).strict();
export type ProjectPerson = z.infer<typeof projectPersonSchema>;
export const personalDataReportSchema = z.object({
  accounts: z.array(z.object({
    accountId: idSchema,
    retrievedAt: z.string().max(40).check(dateTimeCheck).refine(value => new Date(value).getUTCFullYear() > 0),
  }).strict()).min(1).max(90),
}).strict().refine(value => new Set(value.accounts.map(account => account.accountId.toLowerCase())).size === value.accounts.length);
export const personalDataReportResultSchema = z.object({
  accounts: z.array(z.object({accountId: idSchema, status: z.enum(['closed', 'updated'])}).strict()),
}).strict();
export type LinkResult = { url: string; userId: string; expiresAt: string };
