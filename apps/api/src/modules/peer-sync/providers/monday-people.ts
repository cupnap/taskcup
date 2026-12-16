import {z} from 'zod';
import {SourceFailure,type SourcePerson,type SourceProject} from '../project-source';
import type {MondayClient} from './monday-http';
import {mondayId,user,userFields} from './monday-shapes';
import {read} from './source-http';

const batch=100;

export async function mondayPeople(client:MondayClient,ids:string[]):Promise<SourcePerson[]> {
  const found:SourcePerson[]=[];
  for (let start=0;start<ids.length;start+=batch) {
    const slice=ids.slice(start,start+batch);
    const data=await client.query(z.object({users:z.array(user.nullable()).max(slice.length)}),`query TaskcupUsers($ids: [ID!], $limit: Int!) {
      users(ids: $ids, limit: $limit) { ${userFields} }
    }`,{ids:slice,limit:slice.length});
    found.push(...data.users.filter((row):row is SourcePerson=>row!==null && slice.includes(row.id)));
  }
  return found;
}

export async function mondaySubscribers(client:MondayClient,project:SourceProject) {
  const data=await client.query(z.object({boards:z.array(z.object({subscribers:z.array(user.nullable())}).nullable()).max(1)}),
    `query TaskcupSubscribers($board: [ID!]) { boards(ids: $board) { subscribers { ${userFields} } } }`,{board:[read(mondayId,project.id)]});
  const board=data.boards[0];
  if (!board) throw new SourceFailure('unavailable');
  return {items:board.subscribers.filter((row):row is SourcePerson=>row!==null),next:null};
}
