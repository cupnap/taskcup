import {z} from 'zod';
import {idSchema} from '../../common';
import {savedReportOperationSchema} from './saved';

export const grants = {
  'report.view': {tokenScope:'read',scope:'project',roles:['admin','member','viewer']},
  'report.manage': {tokenScope:'project:admin', additionalTokenScopes: ['project:reports'],scope:'project',roles:['admin'],audit:true},
} as const;

export const events = {
  'report.saved.changed': z.object({
    projectId:idSchema, reportId:idSchema, actorId:idSchema, operation:savedReportOperationSchema,
  }),
};

export const publicEvents = ['report.saved.changed'] as const;
