import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema} from '../../common';

export const grants = {
  'forms.manage': {scope:'project',roles:['admin'],sysadmin:true,tokenScope:'project:admin', additionalTokenScopes: ['project:forms'],audit:true,extensionRule:true},
  'forms.read': {scope:'project',roles:['admin','member','viewer'],sysadmin:true,tokenScope:'read',extensionRule:true},
  'forms.edit': {scope:'project',roles:['admin','member'],sysadmin:true,tokenScope:'write',audit:true,extensionRule:true},
} as const;

const attachment = z.object({projectId:idSchema,issueId:idSchema,actorId:idSchema,formId:idSchema,templateId:idSchema,status:z.enum(['open','submitted','locked'])});
export const events = {
  'forms.template.changed': z.object({projectId:idSchema,actorId:idSchema,templateId:idSchema,operation:z.enum(['created','updated','deleted'])}),
  'forms.attached': attachment,
  'forms.submitted': attachment.extend({completedTemplateIds:z.array(idSchema).optional(),formVersion:taskcupNumber().int().positive().optional()}),
  'forms.reopened': attachment,
  'forms.updated': attachment,
  'forms.removed': attachment,
};

export const publicEvents = ['forms.template.changed','forms.attached','forms.submitted','forms.reopened','forms.updated','forms.removed'] as const;
