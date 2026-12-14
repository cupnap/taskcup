import {z} from 'zod';
import {emailSchema,idSchema} from '../../common';

export const forgotPasswordSchema = z.object({email:emailSchema}).strict();
export const adminVerificationSchema = z.object({
  password:z.string().min(1).max(256),
}).strict();
export const adminVerificationStatusSchema = z.object({required:z.boolean(),verified:z.boolean(),
  provider:z.object({id:idSchema,protocol:z.enum(['oidc','saml']),name:z.string()}).nullable().optional(),
});
export const tokenVerificationCodeSchema = z.object({code:z.string().regex(/^[0-9]{8}$/)}).strict();
export const securityMailQueuedSchema = z.object({status:z.literal('queued')});
