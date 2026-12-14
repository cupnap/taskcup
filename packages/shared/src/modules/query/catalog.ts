import { z } from 'zod';
import { idSchema } from '../../common';
import { queryFilterOperationSchema } from './saved';
import { filterSubscriptionOperationSchema } from './subscriptions';
export const grants = {
  'query.search': {tokenScope: 'read', scope: 'global', authenticated: true},
  'query.plugin.read': {scope:'global',authenticated:true,pluginCredential:true},
  'query.plugin.write': {scope:'global',authenticated:true,pluginCredential:true,audit:true},
  'query.jql.sanitize': {tokenScope: 'system:admin', scope: 'global', sysadmin: true, pluginDenied: true},
  'query.filters.write': {tokenScope: 'write', scope: 'global', authenticated: true, audit: true},
  'query.filters.transfer': {tokenScope: 'system:admin', scope: 'global', sysadmin: true, audit: true, pluginDenied: true},
  'query.filters.admin': {tokenScope: 'system:admin', scope: 'global', sysadmin: true, pluginDenied: true},
  'query.subscriptions.read': {tokenScope: 'read', scope: 'global', authenticated: true, pluginDenied: true},
  'query.subscriptions.admin': {tokenScope: 'system:admin', scope: 'global', sysadmin: true, pluginDenied: true, audit: true},
  'query.subscriptions.write': {tokenScope: 'write', scope: 'global', authenticated: true, pluginDenied: true, audit: true},
} as const;
export const events = {
  'query.fields.changed': z.object({}).strict(),
  'query.filters.changed': z.object({
    filterId: idSchema,
    operation: queryFilterOperationSchema,
  }).strict(),
  'query.filter-subscriptions.changed': z.object({
    filterId:idSchema, subscriptionId:idSchema, operation:filterSubscriptionOperationSchema,
  }).strict(),
};
export const publicEvents = ['query.filters.changed','query.filter-subscriptions.changed'] as const;
