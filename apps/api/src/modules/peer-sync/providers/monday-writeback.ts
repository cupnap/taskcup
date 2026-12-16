import {z} from 'zod';
import {SourceFailure,type SourceIssueIdentity,type SourcePatch,type SourceProject,type WritableField} from '../project-source';
import type {MondayBoard} from './monday-board';
import type {MondayClient} from './monday-http';
import {mondayId} from './monday-shapes';
import {invalid,read} from './source-http';
import {sourcePlainText,writeRefused} from './writeback-text';

// The item name is always writable. Description and due date are the board's own long text and date columns,
// so a board without them refuses those fields at write time.
export const mondayWritableFields:readonly WritableField[]=['title','description','dueDate'];
// https://developer.monday.com/api-reference/reference/long-text
const longTextLimit=2000;
const access=z.object({me:z.object({id:mondayId,is_view_only:z.boolean().nullish()}),
  boards:z.array(z.object({permissions:z.string().max(64),owners:z.array(z.object({id:mondayId}).nullable())}).nullable()).max(1)});
const target=z.object({items:z.array(z.object({id:mondayId,state:z.string().max(32).nullish(),board:z.object({id:mondayId}).nullish(),
  parent_item:z.object({id:mondayId,board:z.object({id:mondayId}).nullish()}).nullish()})).max(1)});
const changed=z.object({change_multiple_column_values:z.object({id:mondayId}).nullable()});

// https://developer.monday.com/api-reference/reference/me and .../boards: viewers never edit, and a board limited to
// owners rejects everyone else. Other board permissions depend on the item and are confirmed by the write itself.
export async function checkMondayWriteAccess(client:MondayClient,project:SourceProject) {
  const data=await client.query(access,`query TaskcupWriteAccess($board: [ID!]) {
    me { id is_view_only } boards(ids: $board) { permissions owners { id } }
  }`,{board:[project.id]});
  const board=data.boards[0];
  if (!board) throw new SourceFailure('unavailable');
  if (data.me.is_view_only) throw new SourceFailure('write-denied');
  if (board.permissions==='owners' && !board.owners.some(owner=>owner?.id===data.me.id)) throw new SourceFailure('write-denied');
}

function column(id:string|undefined,field:'description'|'dueDate') {
  if (!id) throw writeRefused(field+':missing-column');
  return id;
}

// A long text column holds plain text, so the description arrives as the text Taskcup shows for it.
export function mondayLongText(description:NonNullable<SourcePatch['description']>) {
  const text=sourcePlainText(description);
  if (Array.from(text).length>longTextLimit) throw writeRefused('description:too-long');
  return text?{text}:null;
}

// https://developer.monday.com/api-reference/reference/columns#change-multiple-column-values with the formats of
// .../reference/name, .../reference/long-text and .../reference/date; null clears a column.
export async function writeMondayItem(client:MondayClient,board:MondayBoard,issue:SourceIssueIdentity,patch:SourcePatch) {
  if (patch.title===undefined && patch.description===undefined && patch.dueDate===undefined) return;
  const id=read(mondayId,issue.id);
  const {items:[found]}=await client.query(target,`query TaskcupWriteTarget($ids: [ID!]) {
    items(ids: $ids, limit: 1) { id state board { id } parent_item { id board { id } } }
  }`,{ids:[id]});
  if (!found?.board || found.id!==id || (found.state && found.state!=='active')) throw new SourceFailure('unavailable');
  const own=found.board.id===board.id,child=found.parent_item?.board?.id===board.id;
  if (!own && !child) throw new SourceFailure('unavailable');
  const layout=own?board.main:board.sub;
  if (!layout) throw invalid();
  const values:Record<string,unknown>={...patch.title!==undefined&&{name:patch.title},
    ...patch.description&&{[column(layout.roles.description,'description')]:mondayLongText(patch.description)},
    ...patch.dueDate!==undefined&&{[column(layout.roles.due,'dueDate')]:patch.dueDate===null?null:{date:patch.dueDate}}};
  const result=await client.mutate(changed,`mutation TaskcupWriteItem($board: ID!, $item: ID!, $values: JSON!) {
    change_multiple_column_values(board_id: $board, item_id: $item, column_values: $values) { id }
  }`,{board:found.board.id,item:id,values:JSON.stringify(values)});
  if (result.change_multiple_column_values?.id!==id) throw new SourceFailure('unavailable');
}
