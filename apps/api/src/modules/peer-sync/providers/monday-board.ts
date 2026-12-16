import {z} from 'zod';
import type {SourceEnvironment,SourceType} from '../project-environment';
import {SourceFailure,type SourceProject} from '../project-source';
import {mondayFields,mondayRoles,mondayStatuses,type MondayBoardLayout} from './monday-columns';
import type {MondayClient} from './monday-http';
import {column,columnFields,group,mondayId,subitemSettings,type MondayGroup} from './monday-shapes';
import {read} from './source-http';

export const subitemPrefix='sub:';
export const itemType:SourceType={id:'item',name:'Item',untranslatedName:'Task',level:'standard'};
export const subitemType:SourceType={id:'subitem',name:'Subitem',untranslatedName:'Sub-task',level:'subtask'};
export type MondayBoard={id:string;main:MondayBoardLayout;sub?:MondayBoardLayout;groups:MondayGroup[]};

const boards=z.object({boards:z.array(z.object({id:mondayId,columns:z.array(column),groups:z.array(group).optional()}).nullable()).max(1)});

async function columns(client:MondayClient,id:string,withGroups:boolean) {
  const data=await client.query(boards,`query TaskcupBoard($board: [ID!]) {
    boards(ids: $board) { id columns { ${columnFields} } ${withGroups?'groups { id title archived deleted position }':''} }
  }`,{board:[id]});
  const board=data.boards[0];
  if (!board || board.id!==id) throw new SourceFailure('unavailable');
  return board;
}

export async function mondayBoard(client:MondayClient,project:SourceProject):Promise<MondayBoard> {
  const board=await columns(client,read(mondayId,project.id),true);
  const main={columns:board.columns,roles:mondayRoles(board.columns),prefix:''};
  const settings=subitemSettings.safeParse(board.columns.find(entry=>entry.type==='subtasks' && !entry.archived)?.settings);
  const subId=settings.success?(settings.data.boardIds??settings.data.board_ids)?.[0]:undefined;
  const subColumns=subId?(await columns(client,subId,false).catch((error:unknown)=>{
    if (error instanceof SourceFailure && error.reason==='unavailable') return undefined;
    throw error;
  }))?.columns:undefined;
  const sub=subColumns && {columns:subColumns,roles:mondayRoles(subColumns),prefix:subitemPrefix};
  return {id:board.id,main,...sub && {sub},groups:board.groups??[]};
}

export function mondayEnvironment(board:MondayBoard):SourceEnvironment {
  return {
    types:board.sub?[itemType,subitemType]:[itemType],
    statuses:[...mondayStatuses(board.main),...board.sub?mondayStatuses(board.sub):[]],
    fields:[...mondayFields(board.main,'',board.groups),...board.sub?mondayFields(board.sub,' (subitems)'):[]],
  };
}
