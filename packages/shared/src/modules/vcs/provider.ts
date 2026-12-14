import { z } from 'zod';

export const vcsProviderSchema = z.enum(['gitlab','bitbucket','github','gitea','bitbucket-dc']);
export type VcsProvider = z.infer<typeof vcsProviderSchema>;
