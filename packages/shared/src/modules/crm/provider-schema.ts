import {z} from 'zod';

export const crmProviderSchema=z.enum(['salesforce','zendesk','hubspot','servicenow']);
export type CrmProvider=z.infer<typeof crmProviderSchema>;
