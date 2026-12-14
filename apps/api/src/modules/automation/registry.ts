import {type Actor,type AutomationRule,type Issue} from '@taskcup/shared';
import {ApiError,type Database,type Transaction} from '../../core';

type Item=Omit<Issue,'actions'>;
export type AutomationActionContext = {tx:Transaction;actor:Actor;owner:Actor;rule:AutomationRule;issue:Item|null;projectId:string|null;runId?:string;
  readIssue:(id:string)=>Promise<Item>;created:(id:string)=>Promise<void>;deleted:(ids:readonly string[])=>void};
export type AutomationAction = (context:AutomationActionContext,config:Readonly<Record<string,string>>)=>Promise<void|{sessionId:string}>;
type Validator=(config:Readonly<Record<string,string>>)=>void;
type Entry={action:AutomationAction;validate?:Validator};
const actions=new Map<string,Entry>();
const instanceActions=new WeakMap<Database,Map<string,Entry>>();
type DeferredResult=(tx:Transaction,runId:string,sessionId:string,owner:Actor)=>Promise<string|null>;
const deferredResults=new WeakMap<Database,DeferredResult>();

export function registerAutomationDeferredResult(db:Database,resolve:DeferredResult) {
  if (deferredResults.has(db)) throw Error('Automation response resolver is already registered');
  deferredResults.set(db,resolve);
  return ()=>{if (deferredResults.get(db)===resolve) deferredResults.delete(db);};
}

export function automationDeferredResult(db:Database,tx:Transaction,runId:string,sessionId:string,owner:Actor) {
  return deferredResults.get(db)?.(tx,runId,sessionId,owner) ?? Promise.resolve(null);
}

// Actions using injected providers belong to the application that created those providers.
export function registerAutomationAction(name:string,action:AutomationAction,validate?:Validator,db?:Database) {
  let registry=actions;
  if (db) {
    registry=instanceActions.get(db)??new Map();
    instanceActions.set(db,registry);
  }
  if (!/^[a-z][a-z0-9_-]{0,30}\.[a-z][a-z0-9_.-]{0,60}$/.test(name) || registry.has(name) || actions.has(name))
    throw Error('Invalid or duplicate automation action');
  const entry={action,validate};
  registry.set(name,entry);
  return ()=>{if (registry.get(name)===entry) registry.delete(name);};
}

export function registeredAction(name:string,config?:Readonly<Record<string,string>>,db?:Database) {
  const entry=(db && instanceActions.get(db)?.get(name))??actions.get(name);
  if (!entry) throw new ApiError(400,'AUTOMATION_ACTION','Unknown rule action');
  if (config) entry.validate?.(config);
  return entry.action;
}
