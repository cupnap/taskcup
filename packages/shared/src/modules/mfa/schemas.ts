import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {dateTimeCheck, ipSchema} from '../../validation';
import {emailSchema, idSchema, passwordSchema} from '../../common';
import {tokenSchema} from '../identity/schemas';
import {loginProofSaltPattern} from './proof-of-work';

export * from './proof-of-work';

const integer = (min: number, max: number) => taskcupNumber().int().min(min).max(max);
export const securityPolicySchema = z.object({
  passwordMinLength: integer(10, 256),
  passwordMinScore: integer(0, 4),
  passwordHistory: integer(0, 10),
  passwordMaxAgeDays: integer(0, 3650),
  sessionHours: integer(1, 8760),
  idleMinutes: integer(0, 1440),
  rememberDays: integer(0, 365),
  captchaAfter: integer(0, 10),
  requireMfaGroupIds: z.array(idSchema).max(200).refine(ids => new Set(ids).size === ids.length),
  adminReauthMinutes: integer(0, 120),
  tokenVerification: z.boolean(),
}).strict();
export type SecurityPolicy = z.infer<typeof securityPolicySchema>;

export const securityPasswordRenewSchema = z.object({ticket: tokenSchema, password: passwordSchema}).strict();
export const securityTicketSchema = z.object({step: z.literal('password'), ticket: tokenSchema});
export const captchaRequestSchema = z.object({email: emailSchema}).strict();
export const captchaChallengeSchema = z.object({
  challenge: z.string(), salt: z.string().regex(loginProofSaltPattern), difficulty: taskcupNumber().int().min(1).max(32),
  expiresAt: z.string().check(dateTimeCheck),
}).strict();
export type CaptchaChallenge = z.infer<typeof captchaChallengeSchema>;
export const accountSessionSchema = z.object({
  id: idSchema,
  current: z.boolean(),
  device: z.string(),
  os: z.enum(['other','iphone','ipad','android','chromeos','windows','macos','linux']),
  ip: ipSchema.nullable(),
  createdAt: z.string().check(dateTimeCheck),
  lastSeenAt: z.string().check(dateTimeCheck),
  expiresAt: z.string().check(dateTimeCheck),
  remembered: z.boolean(),
});

export type AccountSession = z.infer<typeof accountSessionSchema>;
