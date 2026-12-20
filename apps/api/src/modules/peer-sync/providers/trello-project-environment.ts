import {z} from 'zod';
import {clipCharacters} from '@taskcup/shared';
import type {SourceProject} from '../project-source';
import type {SourceEnvironment,SourceStatus,SourceType} from '../project-environment';
import {archivedStatus} from './source-archive';
import {query,read,trelloId,type TrelloClient} from './trello-http';
import {trelloFields} from './trello-project-fields';

const list=z.object({id:trelloId,name:z.string().max(16384),closed:z.boolean(),pos:z.number().finite()});
// Trello has one level of work: the card. Checklist items stay inside its description.
export const cardType:SourceType={id:'card',name:'Card',level:'standard'};

const nameLimit=120;
const done=/\b(?:done|complete[d]?|finished|closed|resolved|shipped|released|archived?)\b|готов|сделан|выполнен|заверш|закрыт/iu;
const active=/\b(?:doing|in progress|progress|wip|review|testing|qa|working|ongoing)\b|в работе|в процессе|делаем|ревью|проверк|тестир/iu;

function category(name:string):SourceStatus['category'] {
  return done.test(name)?'done':active.test(name)?'in-progress':'todo';
}

export async function trelloLists(client:TrelloClient,project:SourceProject):Promise<SourceStatus[]> {
  const raw=await client.json('/boards/'+read(trelloId,project.id)+'/lists'+query({filter:'all',fields:'id,name,closed,pos'}));
  const lists=read(z.array(list).max(10000),raw).sort((a,b)=>Number(a.closed)-Number(b.closed) || a.pos-b.pos);
  const used=new Set<string>();
  // Taskcup status names are unique per project regardless of case; Trello list names are not.
  return [...lists.map(row=>({id:row.id,name:clipCharacters(row.name.replace(/[\0\p{Cs}\p{Cc}]/gu,' ').trim(),nameLimit)||row.id})),archivedStatus]
    .map(row=>{
      let name=row.name;
      for (let copy=2;used.has(name.toLowerCase());copy++) {
        const suffix=' ('+copy+')';
        name=clipCharacters(row.name,nameLimit-suffix.length)+suffix;
      }
      used.add(name.toLowerCase());
      return {id:row.id,name,category:row.id===archivedStatus.id?archivedStatus.category:category(row.name)};
    });
}

export async function trelloEnvironment(client:TrelloClient,project:SourceProject):Promise<SourceEnvironment> {
  // Trello answers an empty list while the Custom Fields Power-Up is off, whether or not the board has fields. Without
  // declared fields, values transferred earlier stay as they are.
  const fields=await trelloFields(client,project);
  return {statuses:await trelloLists(client,project),types:[cardType],...fields.length&&{fields},
    // Trello has permissions for a board and none for its fields.
    openFields:'all'};
}
