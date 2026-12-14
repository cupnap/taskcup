import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema} from '../../common';

export const grants = {
  'links.pages.view': {scope: 'project', extensionRule: true, roles: ['admin', 'member', 'viewer'], sysadmin: true, tokenScope: 'read'},
  'links.pages.manage': {scope: 'project', extensionRule: true, roles: ['admin'], sysadmin: true, tokenScope: 'project:admin', audit: true},
  'links.issue.manage': {scope: 'project', extensionRule: true, roles: ['admin', 'member'], sysadmin: true, tokenScope: 'write'},
  'links.previews.manage': {scope: 'global', sysadmin: true, tokenScope: 'system:admin', audit: true, pluginDenied: true},
  'links.feeds.manage': {scope: 'global', authenticated: true, pluginDenied: true, audit: true,
    sessionOnly: 'Only a signed-in person can issue or revoke feed credentials'},
} as const;

export const events = {
  'links.changed': z.object({
    actorId: idSchema, projectId: idSchema, issueId: idSchema.optional(), linkId: idSchema,
    version: taskcupNumber().int().positive(),
    operation: z.enum(['created', 'updated', 'deleted']),
  }).strict(),
  'links.feed.changed': z.object({
    actorId: idSchema, feedId: idSchema, operation: z.enum(['created', 'deleted']),
  }).strict(),
};

export const publicEvents = ['links.changed'] as const;
