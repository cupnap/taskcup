import {type Action,type Actor,type McpGroup} from '@taskcup/shared';
import {type ZodType,type ZodTypeAny,type output} from 'zod';
import {AccessService,ApiError} from '../../core';
import {taskcupTool} from './tools';

type ResourceKey='projectId'|'boardId'|'issueKey';
type Definition<S extends ZodType<Record<string,unknown>>>={
  name:string;description:string;group:McpGroup;action:Action;input:S;output?:ZodTypeAny;
  scope?:ResourceKey;readOnly?:boolean;destructive?:boolean;idempotent?:boolean;
  run(actor:Actor,input:output<S>):Promise<unknown>;
};

export function entityTool<S extends ZodType<Record<string,unknown>>>(access:AccessService,definition:Definition<S>){
  const {scope,...tool}=definition;
  const readOnly=tool.readOnly ?? tool.group==='read';
  return taskcupTool({...tool,idempotent:tool.idempotent ?? readOnly,readOnly,
    async run(actor,input,client){
      const intent=readOnly?'read':'write';
      if (scope) {
        const {projectId,issueId}=await access.resolveScope(scope,input[scope],client);
        await access.requireProject(actor,tool.action,projectId,client,issueId,intent);
      } else if (!await access.can(actor,tool.action,{},client,intent)) {
        throw new ApiError(403,'FORBIDDEN','Permission denied');
      }
      return tool.run(actor,input);
    },
  });
}
