import {z} from 'zod';
import {idSchema} from '../../common';

export const grants = {
  'goals.home': {scope: 'global', authenticated: true, tokenScope: 'read'},
  'goals.view': {scope: 'project', extensionRule: true, roles: ['admin', 'member', 'viewer'], sysadmin: true, tokenScope: 'read'},
  'goals.manage': {scope: 'project', extensionRule: true, roles: ['admin'], sysadmin: true, tokenScope: 'project:admin', additionalTokenScopes: ['project:goals'], audit: true},
  'goals.edit': {scope: 'project', extensionRule: true, roles: ['admin', 'member', 'viewer'], sysadmin: true, tokenScope: 'project:admin',
    additionalTokenScopes: ['write', 'project:goals'], audit: true},
  'goals.publish': {scope: 'project', extensionRule: true, roles: ['admin', 'member'], sysadmin: true, tokenScope: 'write', audit: true},
  'goals.follow': {scope: 'project', extensionRule: true, roles: ['admin', 'member', 'viewer'], sysadmin: true, tokenScope: 'write'},
  'goals.home.write': {scope: 'global', authenticated: true, tokenScope: 'write', audit: true},
  'goals.home.follow': {scope: 'global', authenticated: true, tokenScope: 'write'},
  'goals.schedule.manage': {scope: 'global', sysadmin: true, tokenScope: 'system:admin', audit: true},
} as const;

export const events = {
  'goals.changed': z.object({projectId: idSchema, actorId: idSchema, goalId: idSchema, operation: z.enum(['created','updated'])}),
  'goals.status.published': z.object({projectId: idSchema, actorId: idSchema, goalId: idSchema.optional(), updateId: idSchema}),
  'goals.status.updated': z.object({projectId: idSchema, actorId: idSchema, goalId: idSchema.optional(), updateId: idSchema}),
  'goals.status.deleted': z.object({projectId: idSchema, actorId: idSchema, goalId: idSchema.optional(), updateId: idSchema}),
  'goals.home.project.changed': z.object({homeProjectId: idSchema, actorId: idSchema, operation: z.enum(['created','updated'])}),
  'goals.home.status.published': z.object({homeProjectId: idSchema, actorId: idSchema, updateId: idSchema}),
  'goals.home.status.updated': z.object({homeProjectId: idSchema, actorId: idSchema, updateId: idSchema}),
  'goals.home.status.deleted': z.object({homeProjectId: idSchema, actorId: idSchema, updateId: idSchema}),
};

export const publicEvents = ['goals.changed', 'goals.status.published', 'goals.status.updated', 'goals.status.deleted',
  'goals.home.project.changed', 'goals.home.status.published', 'goals.home.status.updated', 'goals.home.status.deleted'] as const;
