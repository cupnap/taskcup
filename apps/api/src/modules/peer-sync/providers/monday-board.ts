import {z} from 'zod';
import type {SourceEnvironment,SourceType} from '../project-environment';
import {SourceFailure,type SourceProject} from '../project-source';
import {mondayFields,mondayLayout,mondayOpenColumns,mondayStatuses,type MondayBoardLayout} from './monday-columns';
import type {MondayClient} from './monday-http';
import {column,columnFields,group,mondayId,subitemSettings,type MondayGroup} from './monday-shapes';
import {otherAssigneesField} from './source-assignees';
import {read} from './source-http';

export const subitemPrefix='sub:';
export const itemType:SourceType={id:'item',name:'Item',untranslatedName:'Task',level:'standard'};
export const subitemType:SourceType={id:'subitem',name:'Subitem',untranslatedName:'Sub-task',level:'subtask'};
export type MondayBoard={id:string;main:MondayBoardLayout;sub?:MondayBoardLayout;multiLevel:boolean;groups:MondayGroup[];
  // A column chosen in the mapping is no longer on the board.
  incomplete:boolean};

const boards=z.object({boards:z.array(z.object({id:mondayId,hierarchy_type:z.string().max(64).nullish(),columns:z.array(column),groups:z.array(group).optional()}).nullable()).max(1)});

async function columns(client:MondayClient,id:string,withGroups:boolean) {
  const data=await client.query(boards,`query TaskcupBoard($board: [ID!]) {
    boards(ids: $board) { id hierarchy_type columns { ${columnFields} } ${withGroups?'groups { id title archived deleted position }':''} }
  }`,{board:[id]});
  const board=data.boards[0];
  if (!board || board.id!==id) throw new SourceFailure('unavailable');
  return board;
}

export async function mondayBoard(client:MondayClient,project:SourceProject):Promise<MondayBoard> {
  const board=await columns(client,read(mondayId,project.id),true);
  const choice=project.columns??{};
  const main=mondayLayout(board.columns,'',choice);
  const subtasks=board.columns.find(entry=>entry.type==='subtasks' && !entry.archived);
  // https://developer.monday.com/api-reference/docs/working-with-multi-level-boards: "On multi-level boards there is no separate
  // subitems board", so subitems have the columns of the board itself.
  const multiLevel=board.hierarchy_type?board.hierarchy_type==='multi_level':!subtasks;
  const settings=subitemSettings.safeParse(subtasks?.settings);
  const subId=!multiLevel && settings.success?(settings.data.boardIds??settings.data.board_ids)?.[0]:undefined;
  const subColumns=subId?(await columns(client,subId,false).catch((error:unknown)=>{
    if (error instanceof SourceFailure && error.reason==='unavailable') return undefined;
    throw error;
  }))?.columns:undefined;
  const sub=subColumns && mondayLayout(subColumns,subitemPrefix,choice);
  const selected=[...main.choices,...sub?.choices??[]].filter(column=>column.selected);
  return {id:board.id,main,...sub && {sub},multiLevel,groups:board.groups??[],incomplete:selected.length<Object.keys(choice).length};
}

export function mondayEnvironment(board:MondayBoard):SourceEnvironment {
  return {
    types:board.sub || board.multiLevel?[itemType,subitemType]:[itemType],
    statuses:[...mondayStatuses(board.main),...board.sub?mondayStatuses(board.sub):[]],
    fields:[otherAssigneesField,...mondayFields(board.main,'',board.groups),...board.sub?mondayFields(board.sub,' (subitems)'):[]],
    columns:[...board.main.choices,...board.sub?.choices??[]],
    openFields:[...mondayOpenColumns(board.main),...board.sub?mondayOpenColumns(board.sub):[]],
  };
}
