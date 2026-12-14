import {idSchema, worklogVisibilitySchema, type Actor, type WorklogVisibility} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {ApiError, parse} from './errors';
import {validatePrincipals} from './permission-principals';

type Connection = Pick<PoolClient, 'query'>;

export function activitySubjects(client: Connection, actorId: string, projectId: string) {
  return client.query<{subjects: string[]}>(
    'SELECT permission_subjects($1,$2,false) AS subjects', [actorId, projectId],
  ).then(({rows}) => rows[0]!.subjects);
}

export function activityVisible(restriction: string, subjects: string) {
  return `(${restriction} IS NULL OR ${restriction} = ANY((${subjects})::text[]))`;
}

export function activityVisibility(restriction: string | null): WorklogVisibility | null {
  if (restriction === null) return null;
  const separator = restriction.indexOf(':');
  const kind = restriction.slice(0,separator) as WorklogVisibility['kind'];
  return {kind, id:restriction.slice(separator+1)};
}

export async function activityRestriction(
  client: PoolClient, actor: Actor, projectId: string, visibility: WorklogVisibility | null,
  denied = 'Activity visibility must include your role or group',
) {
  if (visibility === null) return null;
  const principal = visibility.kind + ':' + visibility.id.toLowerCase();
  await validatePrincipals(client, [principal], true);
  if (!(await activitySubjects(client, actor.id, projectId)).includes(principal))
    throw new ApiError(403,'FORBIDDEN',denied);
  return principal;
}

const plainLabel = z.string().trim().min(1).max(255).regex(/^[^\0\p{Cs}]*$/u);
export const restVisibilityInput = z.object({
  type:z.enum(['group','role']), identifier:plainLabel.optional(), value:plainLabel.optional(),
}).strict().refine(visibility => Boolean(visibility.identifier ?? visibility.value), 'Supply a visibility identifier or value');

export const restVisibilityResponse = z.object({type:z.enum(['group','role']), identifier:z.string()});

export function restActivityVisibility(visibility: WorklogVisibility | null | undefined) {
  if (!visibility) return undefined;
  return {type:visibility.kind, identifier:visibility.id};
}

export async function parseRestVisibility(
  client: Connection, visibility: z.infer<typeof restVisibilityInput> | null | undefined,
) {
  if (!visibility) return visibility;
  const {type, identifier, value} = visibility;
  if (identifier) return parse(worklogVisibilitySchema, {kind:type, id:identifier});
  if (type === 'group' && idSchema.safeParse(value).success) return {kind:type, id:value!};
  const table = type === 'role' ? 'permission_roles' : 'permission_groups';
  const {rows:[target]} = await client.query<{id:string}>(
    'SELECT id FROM ' + table + ' WHERE lower(name)=lower($1) OR lower(id::text)=lower($1) ORDER BY (lower(id::text)=lower($1)) DESC LIMIT 1',
    [value],
  );
  if (!target) throw new ApiError(400, 'INVALID_INPUT', 'Unknown visibility principal');
  return parse(worklogVisibilitySchema, {kind:type, id:target.id});
}
