import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema} from '../../common';
import {localeSchema} from '../localization/locale';
import {notificationRuleKindSchema} from '../notification/kinds';

export const mailTemplateKindSchema = z.enum(['notification', 'digest']);
export const mailTemplateQuerySchema = z.object({event:notificationRuleKindSchema.optional()}).strict();
export const mailTemplateEventOptionSchema = z.object({id:idSchema,name:z.string(),archived:z.boolean()});
export const mailTemplateLanguageSchema = localeSchema;
export const mailTemplateVariables = ['subject', 'issueKey', 'issueTitle'] as const;
export const mailTemplatePlaceholder = /\{\{[ \t]*([A-Za-z][A-Za-z0-9]*)[ \t]*\}\}/g;

function templateText(max: number, content: boolean) {
  return z.string().max(max).superRefine((value, ctx) => {
    const slots = [...value.matchAll(mailTemplatePlaceholder)].map(match => match[1]);
    const unparsed = value.replace(mailTemplatePlaceholder, '');
    if (/\{\{|\}\}/.test(unparsed) || slots.some(name => ![...mailTemplateVariables, ...(content ? ['content'] : [])].includes(name ?? '')))
      ctx.addIssue({code:'custom',message:'Unknown or malformed template placeholder'});
    if (content && slots.filter(name => name === 'content').length !== 1)
      ctx.addIssue({code:'custom',message:'The body must contain {{content}} exactly once'});
    if (!content && !value.trim()) ctx.addIssue({code:'custom',message:'The subject must not be blank'});
    if (/\p{Cs}/u.test(value) || (content ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/).test(value))
      ctx.addIssue({code:'custom',message:'Unsupported control character'});
  });
}

export const mailTemplateSchema = z.object({
  subject: templateText(300, false),
  text: templateText(4000, true),
  html: templateText(4000, true),
}).strict();
const version = taskcupNumber().int().min(1).max(2_147_483_647);
export const mailTemplateSaveSchema = z.object({version, template:mailTemplateSchema.nullable()}).strict();
export const mailTemplateViewSchema = z.object({version, configured:z.boolean(), template:mailTemplateSchema}).strict();
export const mailTemplatePreviewInputSchema = z.object({template:mailTemplateSchema}).strict();
export const mailTemplatePreviewSchema = z.object({subject:z.string(),text:z.string(),html:z.string()}).strict();

export type MailTemplateKind = z.infer<typeof mailTemplateKindSchema>;
export type MailTemplateLanguage = z.infer<typeof mailTemplateLanguageSchema>;
export type MailTemplate = z.infer<typeof mailTemplateSchema>;
export type MailTemplateSave = z.infer<typeof mailTemplateSaveSchema>;
export type MailTemplateView = z.infer<typeof mailTemplateViewSchema>;
export type MailTemplatePreview = z.infer<typeof mailTemplatePreviewSchema>;

export const defaultMailTemplate: Readonly<MailTemplate> = {subject:'{{subject}}', text:'{{content}}', html:'{{content}}'};
