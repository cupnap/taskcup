import {Inject, Injectable} from '@nestjs/common';
import {taskcupUnion,taskcupNumber,bulkCreateSchema, type Actor} from '@taskcup/shared';
import {z,ZodError} from 'zod';
import {ApiError, Database, notFound, parse,type Transaction} from '../../core';
import {IssueReader, Issues, issueCreationResultSchema, issueResponseSchema} from '../issues';
import {BulkSelections} from './selection';
import {BulkTasks} from './tasks';

const row = bulkCreateSchema.shape.items.element;
const createInput = bulkCreateSchema.extend({items:z.array(z.unknown()).min(1).max(50)});
const error = z.object({index:taskcupNumber().int().nonnegative(),errorCode:z.string()});
const creationRow = taskcupUnion([error,z.object({index:error.shape.index,issue:issueCreationResultSchema})]);
const fetchRow = taskcupUnion([error,z.object({index:error.shape.index,issue:issueResponseSchema})]);
export const bulkCreationResponse = z.object({taskId:z.string().guid(),items:z.array(creationRow)});
export const bulkFetchResponse = z.object({items:z.array(fetchRow)});

@Injectable()
export class BulkIssueBatches {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(BulkTasks) private readonly tasks: BulkTasks,
    @Inject(BulkSelections) private readonly selections: BulkSelections,
    @Inject(Issues) private readonly issues: Issues,
    @Inject(IssueReader) private readonly reader: IssueReader,
  ) {}

  async create(actor: Actor, input: unknown) {
    const {items,notify} = parse(createInput,input);
    const result = await this.createBatch(actor,notify,items,async item => parse(row,item),
      (tx,current,projectId,item) => this.issues.createInTransaction(tx,current,projectId,item.fields));
    return {...result,items:result.items.map(({status:_status,...item})=>item)};
  }

  async createBatch<T extends {projectId:string}, R>(
    actor:Actor, notify:boolean, items:unknown[], prepare:(item:unknown)=>Promise<T>,
    write:(tx:Transaction,actor:Actor,projectId:string,item:T)=>Promise<{id:string;result:R}>,
  ) {
    const rows = [];
    for (const [index,item] of items.entries()) {
      try {
        rows.push({index,input:await prepare(item)});
      } catch (error) {
        if (error instanceof ZodError) {
          rows.push({index,errorCode:'INVALID_INPUT',status:400});
          continue;
        }
        if (!(error instanceof ApiError) || error.getStatus() < 400 || error.getStatus() >= 500) throw error;
        const body = error.getResponse() as {error:{code:string}};
        rows.push({index,errorCode:body.error.code,status:error.getStatus()});
      }
    }
    if (rows.every(({input}) => !input)) {
      if (rows.every(({status})=>status===404)) throw notFound();
      throw new ApiError(400,'INVALID_INPUT','Provide at least one valid work item');
    }
    const projects = rows.flatMap(({input}) => input ? [input.projectId.toLowerCase()] : []);
    const task = await this.tasks.beginCreation(actor,notify,projects,rows.length);
    const results = [];
    for (const {index,input,errorCode,status} of rows) {
      const projectId = input?.projectId.toLowerCase();
      const result = await this.tasks.createItem(actor,task.id,index,projectId ?? null,(tx,current) =>
        write(tx,current,projectId!,input!));
      results.push(result.errorCode ? {index,errorCode:errorCode ?? result.errorCode,status:status ?? result.errorStatus}
        : {index,issue:result.value!.result});
    }
    return {id:task.id,items:results};
  }

  fetchBatch<T>(actor:Actor,references:readonly (string|null)[],
    read:(result:Awaited<ReturnType<IssueReader['bulk']>>,client:Transaction['client'])=>Promise<T>|T,
    extensions?:ReadonlySet<string>,includeActions = false,
  ) {
    return this.db.transaction(async ({client})=>{
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const targets = await this.selections.references(actor,references,client,true);
      const result = await this.reader.bulk(actor,targets.map(target=>target?.id ?? null),client,extensions,includeActions);
      return read(result,client);
    });
  }

  fetch(actor:Actor,references:string[]) {
    return this.fetchBatch(actor,references,({items,positions})=>{
      const byId = new Map(items.map(issue=>[issue.id,issue]));
      return {items:references.map((_reference,index)=>{
        const issue = byId.get(positions.get(index) ?? '');
        return issue ? {index,issue} : {index,errorCode:'NOT_FOUND'};
      })};
    },undefined,true);
  }
}
