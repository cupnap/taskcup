import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {dateTimeCheck} from '../../validation';
import {idSchema, nameSchema} from '../../common';
import {profileSchema, tokenSchema} from '../identity/schemas';
import {localeSchema} from '../localization/schemas';
import {securityTicketSchema} from '../mfa/schemas';

const factorCode = z.string().trim().regex(/^(?:[0-9]{6}|[a-fA-F0-9]{4}(?:-[a-fA-F0-9]{4}){3})$/);
const recoveryCodes = z.array(factorCode).length(10);
const password = z.string().min(1).max(256);
export const mfaPasswordSchema = z.object({password}).strict();
export const mfaReauthSchema = z.object({password, code: factorCode}).strict();
export const mfaCodeConfirmationSchema = z.object({ticket: tokenSchema, code: factorCode}).strict();

export const mfaStatusSchema = z.object({
  totpEnabled: z.boolean(),
  required: z.boolean(),
  recoveryRemaining: taskcupNumber().int().min(0).max(10),
});
export type MfaStatus = z.infer<typeof mfaStatusSchema>;

export const mfaSetupSchema = z.object({ticket: tokenSchema, secret: z.string(), uri: z.string()});
export const mfaRecoverySchema = z.object({codes: recoveryCodes});
const signedInUser = profileSchema.extend({
  language: localeSchema, languageInherited: z.boolean().optional(),
  id: idSchema, email: z.string(), active: z.boolean(), serviceAccount: z.boolean(),
  sysadmin: z.boolean(), status: z.enum(['active', 'inactive', 'invited']), actions: z.array(z.string()),
});
export const passkeyLoginResultSchema = taskcupUnion([signedInUser, securityTicketSchema]);
export const mfaLoginResultSchema = taskcupUnion([
  passkeyLoginResultSchema,
  mfaRecoverySchema.extend({step: z.literal('recovery'), user: signedInUser}),
  mfaRecoverySchema.extend({step: z.literal('recovery'), renewal: securityTicketSchema}),
]);

const base64url = (max: number) => z.string().min(1).max(max).regex(/^[A-Za-z0-9_-]+$/);
const transport = z.enum(['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb']);
const credentialFields = {
  id: base64url(1400),
  rawId: base64url(1400),
  type: z.literal('public-key'),
  authenticatorAttachment: z.enum(['platform','cross-platform']).optional(),
  clientExtensionResults: z.object({
    credProps: z.object({rk: z.boolean().optional()}).optional(),
  }),
};
const credentialRef = z.object({id: base64url(1400), type: z.literal('public-key'), transports: z.array(transport).optional()});
const publicKeyOptions = z.object({challenge: base64url(128), timeout: taskcupNumber().optional()});
const verification = z.enum(['required','preferred','discouraged']);
export const passkeyRegistrationOptionsSchema = z.object({
  ticket: tokenSchema,
  options: publicKeyOptions.extend({
    rp: z.object({id: z.string(), name: z.string()}),
    user: z.object({id: base64url(100), name: z.string(), displayName: z.string()}),
    pubKeyCredParams: z.array(z.object({type: z.literal('public-key'), alg: taskcupNumber()})),
    attestation: z.literal('none').optional(),
    excludeCredentials: z.array(credentialRef).optional(),
    authenticatorSelection: z.object({
      residentKey: verification.optional(), requireResidentKey: z.boolean().optional(),
      userVerification: verification.optional(),
    }).optional(),
  }),
});
export const passkeyAuthenticationOptionsSchema = z.object({
  ticket: tokenSchema,
  options: publicKeyOptions.extend({
    rpId: z.string().optional(), userVerification: verification.optional(), allowCredentials: z.array(credentialRef).optional(),
  }),
});
export const factorLoginStepSchema = z.discriminatedUnion('step', [
  z.object({step: z.literal('totp'), ticket: tokenSchema}),
  mfaSetupSchema.extend({step: z.literal('totp-enroll')}),
  passkeyAuthenticationOptionsSchema.extend({step: z.literal('passkey'), canUseTotp: z.boolean()}),
]);
export type MfaLoginStep = z.infer<typeof factorLoginStepSchema>;
export const passkeyRegistrationRequestSchema = z.object({name: nameSchema, password}).strict();
export const passkeyRegistrationSchema = z.object({
  ticket: tokenSchema,
  response: z.object({
    ...credentialFields,
    response: z.object({
      clientDataJSON: base64url(8192),
      attestationObject: base64url(65536),
      transports: z.array(transport).max(10).optional(),
    }),
  }),
}).strict();
export const passkeyLoginRequestSchema = z.object({remember: z.boolean().optional()}).strict();
export const passkeyLoginSchema = z.object({
  ticket: tokenSchema,
  response: z.object({
    ...credentialFields,
    response: z.object({
      clientDataJSON: base64url(8192),
      authenticatorData: base64url(8192),
      signature: base64url(4096),
      userHandle: base64url(100).optional(),
    }),
  }),
}).strict();
export const accountPasskeySchema = z.object({
  id: idSchema, name: z.string(), createdAt: z.string().check(dateTimeCheck), lastUsedAt: z.string().check(dateTimeCheck).nullable(),
});
export type AccountPasskey = z.infer<typeof accountPasskeySchema>;
