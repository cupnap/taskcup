import { z } from 'zod';

export const pluginEnvironmentSchema=z.enum(['production','staging','development']);
export type PluginEnvironment=z.infer<typeof pluginEnvironmentSchema>;
