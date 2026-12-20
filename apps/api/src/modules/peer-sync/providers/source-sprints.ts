import {clipCharacters} from '@taskcup/shared';
import type {SourceSprint} from '../project-environment';

const nameLimit=120;

function sprintName(raw:string,id:string) {
  const name=raw.replace(/[\0\p{Cs}]/gu,'').trim(),kept=clipCharacters(name,nameLimit);
  return (kept===name?name:clipCharacters(name,nameLimit-1)+'…')||id;
}

// The last moment of a calendar day.
export const dayEnd=(day:string)=>day.slice(0,10)+'T23:59:59.999Z';

// An iteration has a first and a last day and no moment of completion: it is over once its last day is.
export function iterationSprint({id,name,state,goal,startDate,endDate,calendar='dates'}:Omit<SourceSprint,'completeDate'>):SourceSprint {
  return {id,name:sprintName(name,id),state,calendar,...goal&&{goal},startDate:startDate??null,endDate:endDate??null,...state==='closed'&&{completeDate:endDate?dayEnd(endDate):null}};
}
