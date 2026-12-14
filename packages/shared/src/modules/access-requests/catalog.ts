import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema} from '../../common';

export const grants = {
  'access-requests.submit': {scope:'global', authenticated:true, tokenScope:'write', pluginDenied:true, configurable:false},
} as const;

export const events = {
  'access-requests.submitted': z.object({ids:z.array(idSchema).min(1).max(50)}),
  'access-requests.site-admitted': z.object({requestId:idSchema, userId:idSchema}),
  'access-requests.invited': z.object({count:taskcupNumber().int().positive(), deliveryIds:z.array(idSchema).min(1).max(250).optional()}),
  'access-requests.resolved': z.object({
    requestId:idSchema, projectId:idSchema, issueId:idSchema.optional(), operation:z.enum(['approved','declined']),
  }),
};

export const publicEvents = ['access-requests.invited','access-requests.resolved'] as const;
