import {z} from 'zod';
import {idSchema} from '../../common';
import {incidentProviderSchema,incidentStateSchema,zoomMeetingStateSchema} from './schemas';

export const grants={
  'incidents.manage':{scope:'project',extensionRule:true,roles:['admin'],sysadmin:true,tokenScope:'project:admin',audit:true,pluginDenied:true},
  'incidents.zoom.manage':{scope:'project',extensionRule:true,roles:['admin','member'],sysadmin:true,tokenScope:'write',audit:true,pluginDenied:true},
} as const;

export const events={
  'incidents.connection.changed':z.object({projectId:idSchema,connectionId:idSchema,
    operation:z.enum(['created','updated','deleted','authorization-required'])}),
  'incidents.receipt.ready':z.object({receiptId:idSchema}),
  'incidents.issue.changed':z.object({projectId:idSchema,issueId:idSchema,provider:incidentProviderSchema,state:incidentStateSchema}),
  'incidents.zoom.settings':z.object({projectId:idSchema,enabled:z.boolean()}),
  'incidents.zoom.meeting':z.object({projectId:idSchema,issueId:idSchema,meetingId:idSchema,state:zoomMeetingStateSchema}),
};
export const publicEvents=['incidents.connection.changed','incidents.issue.changed','incidents.zoom.settings','incidents.zoom.meeting'] as const;
