import {type Action,type Actor,type McpGroup} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {type ZodTypeAny,type output} from 'zod';

type BoundTool=(actor:Actor,client?:PoolClient)=>Promise<unknown>;
type Execute=(run:BoundTool)=>Promise<unknown>;

export interface TaskcupTool {
  name:string;
  description:string;
  group:McpGroup;
  action:Action;
  input:ZodTypeAny;
  output?:ZodTypeAny;
  idempotent:boolean;
  readOnly?:boolean;
  destructive?:boolean;
  serviceAccountOnly?:true;
  stage(input:unknown,execute:Execute):Promise<unknown>;
  run(actor:Actor,input:unknown,client?:PoolClient):Promise<unknown>;
}

// The adapter owns input validation, independent of how the client discovers the tool.
export function taskcupTool<S extends ZodTypeAny>(
  definition:Omit<TaskcupTool,'input'|'run'|'stage'> & {input:S;stage?:TaskcupTool['stage'];run(actor:Actor,input:output<S>,client?:PoolClient):Promise<unknown>},
):TaskcupTool {
  function bind(input:unknown):BoundTool{
    const parsed=definition.input.parse(input);
    return (actor,client)=>definition.run(actor,parsed,client);
  }
  return {...definition,run:(actor,input,client)=>bind(input)(actor,client),
    stage:definition.stage??((input,execute)=>execute(bind(input)))};
}
