import {z} from 'zod';
import {clipCharacters} from '@taskcup/shared';
import type {SourcePage,SourcePerson,SourceProject} from '../project-source';
import {query,read,trelloId,type TrelloClient} from './trello-http';
import {sourcePerson} from './source-people';

const name=z.string().max(16384);
const board=z.object({id:trelloId,name,shortLink:z.string().regex(/^[A-Za-z0-9]{1,32}$/u)});
const member=z.object({id:trelloId,fullName:z.string().max(16384).nullish(),username:z.string().max(255).nullish()});

export function trelloPerson(raw:unknown,active:boolean):SourcePerson {
  const {id,fullName,username}=read(member,raw);
  const person=sourcePerson({id,names:[fullName?.replace(/[\0\p{Cc}]/gu,' '),username],active});
  return {...person,name:clipCharacters(person.name,255)};
}

const keyLimit=10;
function boardKey(title:string,shortLink:string) {
  const words=title.normalize('NFKD').replace(/\p{M}/gu,'').toUpperCase().match(/[A-Z0-9]+/gu)??[];
  const initials=words.length>1?words.map(word=>word[0]).join(''):words[0]??'';
  const key=initials.replace(/^[0-9]+/u,'').slice(0,keyLimit);
  return key.length>=2?key:('TR'+shortLink.toUpperCase()).slice(0,keyLimit);
}

// Keys in the default site key format. Boards sharing a key are told apart by their short links, unique in Trello.
export function trelloBoardKeys(boards:readonly {name:string;shortLink:string}[]) {
  const keys=boards.map(row=>boardKey(row.name,row.shortLink));
  return keys.map((key,index)=>keys.indexOf(key)===keys.lastIndexOf(key)?key
    :(key.slice(0,2)+boards[index]!.shortLink.toUpperCase()).slice(0,keyLimit));
}

// Trello boards have no key. A pass keeps the key chosen at its start, so renaming a board later is harmless.
export async function trelloBoards(client:TrelloClient):Promise<SourcePage<SourceProject>> {
  const raw=read(z.array(z.unknown()).max(10000),await client.json('/members/me/boards'+query({filter:'all',fields:'id,name,shortLink'})));
  const boards=raw.flatMap(row=>{
    const parsed=board.safeParse(row);
    return parsed.success?[parsed.data]:[];
  });
  const keys=trelloBoardKeys(boards);
  const items=boards.map((row,index)=>{
    const unique=keys[index]!;
    const title=clipCharacters(row.name.replace(/[\0\p{Cc}]/gu,' ').trim(),120)||unique;
    return {id:row.id,key:unique,name:title};
  });
  return {items,next:null};
}

export async function trelloBoardMembers(client:TrelloClient,project:SourceProject):Promise<SourcePage<SourcePerson>> {
  const raw=await client.json('/boards/'+read(trelloId,project.id)+'/members'+query({fields:'id,fullName,username'}));
  return {items:read(z.array(member).max(10000),raw).map(row=>trelloPerson(row,true)),next:null};
}
