import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import { idSchema } from '../../common';

export const grants = {
  'projects.categories.manage': {audit:true, tokenScope:'system:admin', scope:'global', sysadmin:true},
  'projects.identity.manage': {tokenScope:'system:admin', scope:'global', sysadmin:true},
  'projects.star': {tokenScope:'write', scope:'global', authenticated:true},
  'projects.migration': {audit:true, tokenScope:'project:admin', scope:'project', roles:['admin']},
  'projects.templates.manage': {audit:true, tokenScope:'system:admin', scope:'global', sysadmin:true},
  'projects.trash': {audit:true, tokenScope:'system:admin', scope:'global', sysadmin:true},
  'projects.trash.team': {audit:true, tokenScope:'project:admin', scope:'project', roles:['admin']},
  'projects.trash.view': {tokenScope:'system:admin', scope:'global', sysadmin:true},
  'project.create': { audit:true, tokenScope: 'system:admin',
    scope: 'global',
    sysadmin: true,
    authenticatedWhen: 'PROJECT_CREATE_FOR_ALL_USERS',
  },
  'project.list': { tokenScope: 'read', scope: 'global', authenticated: true },
  'project.settings.list': { tokenScope: 'system:admin', scope: 'global', sysadmin: true },
  'project.view': { tokenScope: 'read', scope: 'project', roles: ['admin', 'member', 'viewer'] },
  'project.update': { audit:true, tokenScope: 'project:admin', scope: 'project', roles: ['admin'], sysadmin: true },
  'project.restore': { audit:true, tokenScope: 'project:admin', scope: 'project', configurable: false },
  'project.settings.view': { tokenScope: 'read',
    scope: 'project',
    roles: ['admin', 'member', 'viewer'],
    sysadmin: true,
  },
} as const;
const operation = z.enum(['created','updated','deleted']);
const projectEvent = z.object({ projectId: idSchema, actorId: idSchema.optional() });
export const events = {
  'project.created': projectEvent,
  'project.updated': projectEvent,
  'project.archived': projectEvent,
  'project.trashed': projectEvent,
  'project.recovered': projectEvent,
  'project.purged': projectEvent,
  'projects.migration.completed': z.object({projectId:idSchema,targetProjectId:idSchema,projectIds:z.array(idSchema).length(2),actorId:idSchema,jobId:idSchema,count:taskcupNumber().int().nonnegative()}),
  'projects.template.changed': z.object({templateId:idSchema,actorId:idSchema,operation}),
  'projects.category.changed': z.object({categoryId:idSchema,actorId:idSchema,operation}),
  'projects.shortcut.changed': z.object({projectId:idSchema,shortcutId:idSchema,actorId:idSchema,operation}),
};

export const publicEvents = [
  'project.created',
  'project.updated',
  'project.archived',
  'project.trashed',
  'project.recovered',
  'project.purged',
  'projects.migration.completed',
  'projects.category.changed',
  'projects.template.changed',
  'projects.shortcut.changed',
] as const satisfies readonly (keyof typeof events)[];

export const projectFanoutEvents = ['projects.migration.completed'] as const satisfies readonly (typeof publicEvents)[number][];
