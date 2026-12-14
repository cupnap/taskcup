import {entityPropertyKeySchema, entityPropertyResponseSchema, entityPropertyValueSchema, type EntityPropertyValue} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {ApiError, parse} from './errors';

export const activityPropertiesInput = entityPropertyResponseSchema.array().max(100)
  .refine(properties => new Set(properties.map(({key}) => key)).size === properties.length, 'Property keys must be unique');
export const activityPropertyKeys = z.object({
  keys:z.array(z.object({key:entityPropertyKeySchema, self:z.string()})),
});

type Table = 'issue_comments' | 'worklog_entries';
type Connection = Pick<PoolClient,'query'>;
type Property = z.infer<typeof entityPropertyResponseSchema>;

const maxValueBytes = 32768;
const maxTotalBytes = 1024 * 1024;

function propertyJson(value: unknown) {
  const json = JSON.stringify(parse(entityPropertyValueSchema,value));
  if (Buffer.byteLength(json) > maxValueBytes)
    throw new ApiError(400,'INVALID_INPUT','Property value exceeds 32768 UTF-8 bytes');
  return json;
}

export async function putActivityProperties(client: Connection, table: Table, id: string, properties: Property[]) {
  if (!properties.length) return;
  for (const {value} of properties) propertyJson(value);
  const json = JSON.stringify(Object.fromEntries(properties.map(({key,value}) => [key,value])));
  const changed = await client.query(
    `UPDATE ${table} SET properties=properties || $2::jsonb WHERE id=$1
      AND (SELECT count(*) FROM jsonb_object_keys(properties || $2::jsonb))<=100
      AND octet_length((properties || $2::jsonb)::text)<=$3`,
    [id, json, maxTotalBytes],
  );
  if (!changed.rowCount) throw new ApiError(409,'PROPERTY_LIMIT','Activity properties exceed the configured quota');
}

export async function activityPropertyNames(client: Connection, table: Table, id: string) {
  const {rows} = await client.query<{key:string}>(
    `SELECT key FROM ${table}, jsonb_object_keys(properties) key WHERE id=$1 ORDER BY key`, [id],
  );
  return rows.map(({key})=>key);
}

export function activityPropertyLinks(names:string[],path:string) {
  return {keys:names.map(key=>({key,self:path+'/'+encodeURIComponent(key)}))};
}

const missingProperty = () => new ApiError(404,'NOT_FOUND','Property not found');

export async function readActivityProperty(client: Connection, table: Table, id: string, key: string) {
  const {rows:[row]} = await client.query<{value:EntityPropertyValue}>(
    `SELECT properties->$2 AS value FROM ${table} WHERE id=$1 AND properties ? $2`, [id,key],
  );
  if (!row) throw missingProperty();
  return {key,value:row.value};
}

export async function putActivityProperty(client: Connection, table: Table, id: string, key: string, value: EntityPropertyValue) {
  const {rows:[row]} = await client.query<{exists:boolean}>(
    `SELECT properties ? $2 AS exists FROM ${table} WHERE id=$1`, [id,key],
  );
  await putActivityProperties(client, table, id, [{key,value}]);
  return {status:row!.exists ? 200 : 201, property:{key,value}};
}

export async function removeActivityProperty(client: Connection, table: Table, id: string, key: string) {
  const removed = await client.query(
    `UPDATE ${table} SET properties=properties-$2 WHERE id=$1 AND properties ? $2`, [id,key],
  );
  if (!removed.rowCount) throw missingProperty();
}
