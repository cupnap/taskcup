import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {taskcupRecord} from '../../validation-record';
import {pageSchema} from '../../common';

const name=z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);
// PostgreSQL reserves these names in every table.
const systemColumns=new Set(['tableoid','xmin','cmin','xmax','cmax','ctid']);
const column=name.refine(value=>!systemColumns.has(value));
const type=z.enum(['text','number','integer','boolean']);
const columnMap=taskcupRecord(column,type).refine(columns=>Object.keys(columns).length>=1 && Object.keys(columns).length<=32);
const step=z.discriminatedUnion('operation',[
  z.object({operation:z.literal('createTable'),table:name,primaryKey:name,columns:columnMap}).strict(),
  z.object({operation:z.literal('addColumn'),table:name,column,type}).strict(),
  z.object({operation:z.literal('dropColumn'),table:name,column:name}).strict(),
  z.object({operation:z.literal('dropTable'),table:name}).strict(),
]);
const migration=z.object({version:taskcupNumber().int().positive().max(64),steps:z.array(step).min(1).max(16)}).strict();
export type PluginSqlMigration=z.infer<typeof migration>;
export type PluginSqlStep=z.infer<typeof step>;
export type PluginSqlColumnType=z.infer<typeof type>;
export type PluginSqlTable={primaryKey:string;columns:Map<string,PluginSqlColumnType>};

export function describePluginSqlTables(migrations:readonly PluginSqlMigration[]) {
  const tables=new Map<string,PluginSqlTable>();
  for (const [index,migration] of migrations.entries()) {
    if (migration.version!==index+1) return;
    for (const step of migration.steps) {
      const current=tables.get(step.table);
      switch (step.operation) {
        case 'createTable': {
          if (current || tables.size>=16 || !Object.hasOwn(step.columns,step.primaryKey)) return;
          tables.set(step.table,{primaryKey:step.primaryKey,columns:new Map(Object.entries(step.columns))});
          break;
        }
        case 'addColumn':
          if (!current || current.columns.has(step.column) || current.columns.size>=32) return;
          current.columns.set(step.column,step.type);
          break;
        case 'dropColumn':
          if (!current || current.primaryKey===step.column || !current.columns.delete(step.column)) return;
          break;
        case 'dropTable':
          if (!tables.delete(step.table)) return;
          break;
      }
    }
  }
  return tables;
}

export const pluginSqlStoreSchema=z.object({migrations:z.array(migration).min(1).max(64)}).strict()
  .refine(store=>describePluginSqlTables(store.migrations)!==undefined,'SQL migrations must be contiguous and use valid tables and columns');

const scalar=taskcupUnion([z.string().max(1024).regex(/^[^\0\p{Cs}]*$/u),taskcupNumber().finite(),z.boolean(),z.null()]);
const values=taskcupRecord(name,scalar).refine(entries=>Object.keys(entries).length>=1 && Object.keys(entries).length<=32);
const predicate=z.object({
  operator:z.enum(['eq','ne','lt','lte','gt','gte']),
  value:scalar,
}).strict().refine(predicate=>predicate.value!==null || predicate.operator==='eq' || predicate.operator==='ne');
const select=pageSchema.extend({
  operation:z.literal('select'),table:name,
  where:taskcupRecord(name,predicate).refine(fields=>Object.keys(fields).length<=16).optional(),
  direction:z.enum(['asc','desc']).default('asc'),
}).strict();
export const pluginSqlSelectSchema=select;
export const pluginSqlWriteSchema=z.discriminatedUnion('operation',[
  z.object({operation:z.literal('insert'),table:name,row:values}).strict(),
  z.object({operation:z.literal('update'),table:name,key:scalar,row:values}).strict(),
  z.object({operation:z.literal('delete'),table:name,key:scalar}).strict(),
]);
export const pluginSqlPageSchema=z.object({
  rows:z.array(taskcupRecord(z.string(), scalar)),nextCursor:z.string().nullable(),
}).strict();
export const pluginSqlWriteResultSchema=z.object({rows:z.array(taskcupRecord(z.string(), scalar)).max(1)}).strict();
