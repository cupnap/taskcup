import { z } from 'zod';
import { idSchema } from '../../common';

export const pluginWorkflowUsageSchema=z.object({
  id:z.string(),
  workflowName:z.string(),
  schemeName:z.string(),
  projectId:idSchema.nullable(),
  draft:z.boolean(),
}).strict();
export type PluginWorkflowUsage=z.infer<typeof pluginWorkflowUsageSchema>;
