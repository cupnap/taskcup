import {z} from 'zod';
import type {SourcePerson} from '../project-source';
import {identifier,timestamp} from './source-http';
import {sourcePerson} from './source-people';

export const mondayId=z.union([z.string(),z.number().int().nonnegative().safe()]).transform(String).pipe(z.string().regex(/^[1-9]\d{0,19}$/u));
const text=z.string().max(1_000_000);
export const userFields='id name email enabled';
export const user=z.object({id:mondayId,name:z.string().max(255).nullish(),email:z.string().max(254).nullish(),enabled:z.boolean().nullish()})
  .transform(({id,name,email,enabled}):SourcePerson=>sourcePerson({id,names:[name],email,active:enabled??false}));

export const columnFields='id title type archived settings';
export const column=z.object({id:identifier,title:z.string().max(255),type:z.string().max(64),archived:z.boolean().nullish(),settings:z.unknown().optional()});
export type MondayColumn=z.infer<typeof column>;
export const group=z.object({id:identifier,title:z.string().max(255),archived:z.boolean().nullish(),deleted:z.boolean().nullish(),position:z.string().nullish()});
export type MondayGroup=z.infer<typeof group>;
export const statusSettings=z.object({labels:z.array(z.object({id:z.number().int().nonnegative(),label:z.string().max(255),
  is_done:z.boolean().nullish(),is_deactivated:z.boolean().nullish(),index:z.number().int().nullish()}))});
export const dropdownSettings=z.object({labels:z.array(z.object({id:z.number().int().nonnegative(),label:z.string().max(255)}))});
export const subitemSettings=z.object({boardIds:z.array(mondayId).optional(),board_ids:z.array(mondayId).optional()});

// https://developer.monday.com/api-reference/docs/working-with-multi-level-boards#get-values-for-rollup-columns: without the
// capability the answer leaves out every column with rollup, also on items without subitems. A status of such a column is a
// BatteryValue: the label indices of the subitems, or the single one of an item without them.
export const valueFields=`id type text value
  ... on StatusValue { index label is_done }
  ... on PeopleValue { persons_and_teams { id kind } }
  ... on DropdownValue { values { id label } }
  ... on DateValue { date time }
  ... on TagsValue { tags { id name } }
  ... on BatteryValue { battery_value { key count } }`;
export const columnValue=z.object({id:identifier,type:z.string().max(64),text:text.nullish(),value:z.unknown().optional(),
  index:z.number().int().nullish(),label:z.string().max(255).nullish(),is_done:z.boolean().nullish(),
  persons_and_teams:z.array(z.object({id:mondayId,kind:z.string().max(32)})).nullish(),
  values:z.array(z.object({id:z.union([z.string(),z.number()]).transform(String),label:z.string().max(255)})).nullish(),
  date:z.string().max(32).nullish(),time:z.string().max(32).nullish(),
  tags:z.array(z.object({id:mondayId,name:z.string().max(255)})).nullish(),
  battery_value:z.array(z.object({key:z.union([z.string(),z.number()]).transform(String),count:z.number().int().nonnegative()})).nullish()});
export type MondayValue=z.infer<typeof columnValue>;

const itemCore=`id name state created_at updated_at creator { ${userFields} } group { id title }
  column_values(capabilities: [CALCULATED]) { ${valueFields} } updates(limit: 100) { id updated_at } assets { id }`;
export const itemFields=`${itemCore} subitems { parent_item { id } ${itemCore} }`;
// A multi-level board has up to five layers of subitems, so an item has at most five ancestors.
const ancestors=Array.from({length:4}).reduce<string>(inner=>`parent_item { id ${inner} }`,'');
export const readFields=`${itemCore} board { id } parent_item { id board { id } ${ancestors} }`;
const core={id:mondayId,name:z.string().max(1_000_000),state:z.string().max(32).nullish(),created_at:timestamp,updated_at:timestamp.nullish(),
  creator:user.nullish(),group:z.object({id:identifier,title:z.string().max(255)}).nullish(),
  column_values:z.array(columnValue),updates:z.array(z.object({id:mondayId,updated_at:timestamp.nullish()})),
  assets:z.array(z.object({id:mondayId}).nullable()).transform(rows=>rows.filter(row=>row!==null))};
export const item=z.object({...core,subitems:z.array(z.unknown()).nullish()});
export const subitem=z.object({...core,parent_item:z.object({id:mondayId}).nullish()});
type Ancestor={id:string;parent_item?:Ancestor|null};
const ancestor:z.ZodType<Ancestor>=z.lazy(()=>z.object({id:mondayId,parent_item:ancestor.nullish()}));
export const readItem=z.object({...core,board:z.object({id:mondayId}).nullish(),
  parent_item:z.object({id:mondayId,board:z.object({id:mondayId}).nullish(),parent_item:ancestor.nullish()}).nullish()});
// Taskcup has one level of subtasks: a deeper subitem moves under the item at the top, and a link keeps its direct parent.
export type MondayItem=Omit<z.infer<typeof readItem>,'parent_item'> & {parent?:{id:string;direct:string}};
export function topParent(parent:Ancestor):NonNullable<MondayItem['parent']> {
  let top=parent;
  while (top.parent_item) top=top.parent_item;
  return {id:top.id,direct:parent.id};
}

export const assetFields=`id name file_extension file_size created_at uploaded_by { ${userFields} }`;
export const asset=z.object({id:mondayId,name:z.string().min(1).max(1000),file_extension:z.string().max(64).nullish(),
  file_size:z.number().int().nonnegative().safe(),created_at:timestamp.nullish(),uploaded_by:user.nullish()});
export const updateFields=`id body text_body created_at updated_at creator { ${userFields} }`;
export const update=z.object({id:mondayId,body:text.nullish(),text_body:text.nullish(),created_at:timestamp,updated_at:timestamp.nullish(),creator:user.nullish()});
export type MondayUpdate=z.infer<typeof update>;
