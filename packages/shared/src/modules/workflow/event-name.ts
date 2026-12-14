import {z} from 'zod';

export const workflowEventNameSchema = z.string().min(1).max(64).regex(/^[a-z][a-z0-9_.-]*$/);
