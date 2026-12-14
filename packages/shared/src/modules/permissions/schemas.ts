import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import { idSchema, nameSchema } from '../../common';

export const permissionPrincipalSchema = taskcupPipeline(z
  .string()
  .max(80)
  .refine((value) => {
    if (['anyone', 'authenticated', 'sysadmin', 'author', 'assignee'].includes(value))
      return true;
    const [kind, id, ...rest] = value.split(':');
    if (
      rest.length ||
      !id ||
      !kind ||
      !['user', 'group', 'role'].includes(kind)
    )
      return false;
    return (
      (kind === 'role' && ['admin', 'member', 'viewer'].includes(id)) ||
      idSchema.safeParse(id).success
    );
  })
  .transform((value) => value.toLowerCase()));
export const permissionCopySchema = z
  .object({ sourceId: idSchema, name: nameSchema })
  .strict();
export const permissionAssignmentSchema = z
  .object({ schemeId: idSchema })
  .strict();
export const permissionChangeSchema = z
  .object({
    version: taskcupNumber().int().positive(),
    rules: z
      .record(z.string().max(128), z.array(permissionPrincipalSchema).max(1000))
      .refine(
        (r) => Object.keys(r).length > 0 && Object.keys(r).length <= 1000,
      ),
  })
  .strict();
export type PermissionScheme = {
  id: string;
  name: string;
  version: number;
  rules: Record<string, string[]>;
};
