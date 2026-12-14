import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema} from '../../common';
import {teamOperationSchema} from './schemas';

export const grants = {
  'teams.view': {scope: 'global', authenticated: true, tokenScope: 'read', pluginDenied: true},
  'teams.change': {scope: 'global', authenticated: true, tokenScope: 'write', audit: true, pluginDenied: true},
  'teams.admin': {scope: 'global', sysadmin: true, tokenScope: 'system:admin', pluginDenied: true},
  'teams.hierarchy.manage': {scope: 'global', sysadmin: true, tokenScope: 'system:admin', audit: true},
} as const;

export const events = {
  'teams.changed': z.object({
    teamId: idSchema, actorId: idSchema,
    operation: teamOperationSchema,
  }),
  'teams.hierarchy.changed': z.object({actorId: idSchema, version: taskcupNumber().int().positive()}),
};

export const publicEvents = ['teams.changed', 'teams.hierarchy.changed'] as const;
