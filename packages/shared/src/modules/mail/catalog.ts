import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import { idSchema } from '../../common';
import {mailTemplateKindSchema, mailTemplateLanguageSchema, mailTemplateQuerySchema} from './templates';

export const grants = {
  'mail.admin': {scope: 'global', sysadmin: true, audit: true, tokenScope: 'system:admin'},
  'mail.manage': {scope: 'project', roles: ['admin'], sysadmin: true, audit: true, tokenScope: 'project:admin'},
  'mail.use': {pluginDenied:true,scope: 'global', authenticated: true, tokenScope: 'read'},
} as const;

const templateChange = z.object({kind:mailTemplateKindSchema, language:mailTemplateLanguageSchema,
  event:mailTemplateQuerySchema.shape.event,version:taskcupNumber().int().positive(),configured:z.boolean()});

export const events = {
  'mail.test.requested': z.object({id: idSchema}),
  'mail.verification.requested': z.object({id: idSchema}),
  'mail.template.changed': templateChange,
  'mail.project-template.changed': templateChange.extend({projectId:idSchema,actorId:idSchema}),
};

export const publicEvents = ['mail.template.changed','mail.project-template.changed'] as const;
