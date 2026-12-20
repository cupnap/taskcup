import {ApiError} from '../../../core';
import {SourceFailure,type RecordProblem} from '../project-source';
import {pauseFor,pauseLeft} from './source-pause';

// A worker call has 60 s for its source requests, and a call that runs out repeats from the same cursor.
// A page that needs requests per record therefore renders in small groups and stops after half of that time:
// a slow source commits part of the page and resumes after it instead of repeating the whole page forever.
export const recordBudgetMs=30_000;

// The source asks to wait or cannot be reached: the same request can succeed later.
export const interrupted=(error:unknown)=>error instanceof SourceFailure && error.reason==='retry' || error instanceof ApiError && error.getStatus()>=500;

// Whether a page with something in it ends at this failure. A source that asks to wait is left alone for as long as it asks.
export function endsPage(error:unknown) {
  if (!interrupted(error)) return false;
  if (error instanceof SourceFailure) pauseFor(error.retryAfterMs);
  return true;
}

// A group can stop early too: it says how many of its records it consumed. Once something is rendered, a source that asks to wait
// ends the page there: the next call waits, and starts after the records already read.
export async function renderWithinBudget<T,R>(rows:T[],group:number,
  render:(rows:T[],expired:()=>boolean,nothingBefore:boolean)=>Promise<{items:R[];problems:RecordProblem[];consumed?:number}>,budgetMs=recordBudgetMs) {
  const started=Date.now(),items:R[]=[],problems:RecordProblem[]=[];
  const expired=()=>Date.now()-started>=budgetMs || pauseLeft()>0;
  let consumed=0;
  while (consumed<rows.length && (consumed===0 || !expired())) {
    const portion=rows.slice(consumed,consumed+group);
    let part;
    try {part=await render(portion,expired,consumed===0);}
    catch (error) {
      if (consumed===0 || !endsPage(error)) throw error;
      break;
    }
    items.push(...part.items);
    problems.push(...part.problems);
    consumed+=part.consumed??portion.length;
    if (part.consumed!==undefined && part.consumed<portion.length) break;
  }
  return {items,problems,consumed};
}
