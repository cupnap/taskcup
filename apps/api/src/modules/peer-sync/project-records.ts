import {withWorkerSavepoint} from '../../core/issue-transfer';
import type {Transaction} from '../../core';
import {SourceFailure,type RecordProblem} from './project-source';
import {rejectedRecord} from './project-reports';

// Keep the set-based fast path. Bisect only a failed group; PostgreSQL errors abort a
// transaction until its savepoint is rolled back, including writes by nested services.
export async function writeRecords<T>(tx:Transaction,records:T[],write:(group:T[])=>Promise<number>,
  reject:(row:T,error:unknown)=>Promise<void>):Promise<number> {
  const failed:{row:T;error:unknown}[]=[];
  async function attempt(group:T[]):Promise<number> {
    try {
      return await withWorkerSavepoint(tx.client,()=>write(group));
    } catch (error) {
      const code=typeof error==='object' && error && 'code' in error?String(error.code):'';
      if (/^(08|25|40|53|57|58|ECONN|ETIMEDOUT)/.test(code) || error instanceof SourceFailure && (error.reason==='authorization'||error.reason==='retry')) throw error;
      if (group.length===1) {failed.push({row:group[0]!,error});return 0;}
      const half=Math.floor(group.length/2);
      return await attempt(group.slice(0,half))+await attempt(group.slice(half));
    }
  }
  if (!records.length) return 0;
  const count=await attempt(records);
  for (const {row,error} of failed) await reject(row,error);
  return count;
}

function recordId(value:unknown,index:number) {
  const id=value && typeof value==='object' && 'id' in value?value.id:null;
  return typeof id==='string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id) || typeof id==='number' && Number.isSafeInteger(id)?String(id):'row-'+String(index+1);
}

export function parseRecords<T>(raw:unknown[],convert:(value:unknown)=>T) {
  const items:T[]=[],problems:RecordProblem[]=[];
  for (const [index,value] of raw.entries()) {
    try {items.push(convert(value));}
    catch (error) {problems.push(rejectedRecord(recordId(value,index),error));}
  }
  return {items,problems};
}
