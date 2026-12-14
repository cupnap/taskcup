import { z } from 'zod';
import { idSchema } from '../../common';
export const roleSchema = z.enum(['admin', 'member', 'viewer']);
export const memberSchema = z
  .object({ userId: idSchema, role: roleSchema })
  .strict();
export type Member = {
  userId: string;
  email?: string;
  name: string;
  serviceAccount?: boolean;
  role: z.infer<typeof roleSchema>;
};
export type RosterMember = Member & {active: boolean};
