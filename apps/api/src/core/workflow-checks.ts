import {AsyncLocalStorage} from 'node:async_hooks';
import type {Database} from './database';
import {ApiError} from './errors';

type Decision = 'allowed' | 'denied' | 'unavailable';
type Check = {key:string; evaluate:(signal:AbortSignal)=>Promise<Decision>};
type State = {decisions:Map<string,Decision>; snapshots:Map<string,string>};
const active = new AsyncLocalStorage<State>();
const checkBudget = 12;
export const workflowCheckDeadline = 1200;

export const unavailableWorkflowPlugin = () =>
  new ApiError(409,'WORKFLOW_PLUGIN_UNAVAILABLE','A required workflow app is unavailable');

class EvaluationRequired extends Error {
  constructor(readonly pending:readonly Check[]) { super('Workflow app evaluation required'); }
}

export function workflowDecisions(subject:string,snapshot:string,checks:readonly Check[]): readonly Decision[] {
  const state=active.getStore();
  if (!state) throw unavailableWorkflowPlugin();
  const {decisions,snapshots}=state;
  const previous=snapshots.get(subject);
  if (previous && previous!==snapshot)
    throw new ApiError(409,'WORKFLOW_STALE','The work item or workflow changed during app evaluation');
  snapshots.set(subject,snapshot);
  const pending=checks.filter(check=>!decisions.has(check.key));
  if (pending.length) throw new EvaluationRequired(pending);
  return checks.map(check=>decisions.get(check.key)!);
}

// Call at a transaction entry point. A challenge unwinds the entire write before
// contacting the app. Retrying still performs all local authorization and SQL locks.
export function withWorkflowChecks<T>(db:Database,work:()=>Promise<T>):Promise<T> {
  if (db.inTransaction || active.getStore()) return work();
  const decisions=new Map<string,Decision>();
  return active.run({decisions,snapshots:new Map()},async ()=>{
    const expires=performance.now()+workflowCheckDeadline;
    let evaluations=0;
    for (;;) {
      try {
        return await work();
      } catch (error) {
        if (!(error instanceof EvaluationRequired)) throw error;
        for (const check of error.pending) {
          const left=Math.ceil(expires-performance.now());
          if (left<1 || evaluations>=checkBudget) {
            decisions.set(check.key,'unavailable');
            continue;
          }
          evaluations++;
          decisions.set(check.key,await check.evaluate(AbortSignal.timeout(left)));
        }
      }
    }
  });
}
