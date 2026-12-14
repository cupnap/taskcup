import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema} from '../../common';

export const grants = {
  'directory-sync.manage': {scope:'global',sysadmin:true,tokenScope:'system:admin',audit:true,pluginDenied:true},
  'directory-sync.provision': {scope:'global',authenticated:true,tokenScope:'directory:provision',audit:true,pluginDenied:true,requiredCredential:'provision'},
} as const;

export const events = {
  'directory-sync.source.changed': z.object({sourceId:idSchema,operation:z.enum(['created','updated','deleted'])}),
  'directory-sync.user.changed': z.object({sourceId:idSchema,userId:idSchema,operation:z.enum(['created','updated','deactivated','deleted'])}),
  'directory-sync.group.changed': z.object({sourceId:idSchema,groupId:idSchema,operation:z.enum(['created','updated','deleted'])}),
  'directory-sync.nesting.changed': z.object({parentId:idSchema,childId:idSchema,operation:z.enum(['added','removed'])}),
  'directory-sync.completed': z.object({sourceId:idSchema,created:taskcupNumber().int(),updated:taskcupNumber().int(),deactivated:taskcupNumber().int()}),
  'directory-sync.requested': z.object({sourceId:idSchema,runId:idSchema}),
};
export const publicEvents = ['directory-sync.source.changed','directory-sync.user.changed','directory-sync.group.changed',
  'directory-sync.nesting.changed','directory-sync.completed'] as const satisfies readonly (keyof typeof events)[];
