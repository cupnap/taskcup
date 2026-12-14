import {z} from 'zod';

export const pluginLocalPathSchema = z.string().max(512)
  .regex(/^\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/);
