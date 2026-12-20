import {SourceFailure} from '../project-source';
import type {ClickUpReader} from './clickup-http';
import {recordBudgetMs} from './record-budget';

// https://developer.clickup.com/docs/rate-limits allows 100 requests a minute on most plans, and a refused call repeats from its
// cursor: a call that needs more of them would never get further. Each call therefore stops when it has spent its share, and
// the next one resumes after it. One turn of the transfer may read a page, the catalogue and the page again. The last record of
// a page may take a few requests more, for the tasks above it.
// A preview gets what the start after it leaves: the catalogue and the search for the project.
export const callRequests=26,environmentRequests=30,previewRequests=60;

// Other work on the same token may leave a call less than its share. What it has read by then is kept.
export const refused=(error:unknown)=>error instanceof SourceFailure && error.reason==='retry';

export type MeteredReader=ClickUpReader & {spent():boolean;left():number};

export function meteredReader(client:ClickUpReader,requests:number):MeteredReader {
  const started=Date.now();
  let left=requests;
  return {get:(path,query)=>{
    left--;
    return client.get(path,query);
  },left:()=>left,spent:()=>left<=0 || Date.now()-started>=recordBudgetMs};
}
