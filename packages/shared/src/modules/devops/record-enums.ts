import { z } from 'zod';

export const devopsText = (length:number) =>
  z.string().trim().min(1).max(length).regex(/^[^\u0000-\u001f\ud800-\udfff]+$/u);
export const devopsProviderSchema = z.enum([
  'generic', 'github', 'gitlab', 'bitbucket', 'jenkins', 'circleci', 'azure-pipelines', 'octopus',
  'harness', 'bamboo', 'gitea', 'launchdarkly', 'split', 'optimizely', 'snyk', 'mend',
]);
export const devopsEnvironmentTypeSchema = z.enum(['unmapped','development','testing','staging','production']);
export const devopsEnvironmentSchema = z.object({
  id:devopsText(255), name:devopsText(255), type:devopsEnvironmentTypeSchema,
}).strict();
