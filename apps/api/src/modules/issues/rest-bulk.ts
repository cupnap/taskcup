import {Inject, Injectable} from '@nestjs/common';
import {taskcupNumber,errorSchema,type Actor} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService,ApiError,Database,notFound,type Transaction} from '../../core';
import {restExternalIds,restId} from '../../core/rest-ids';
import {IssueReader} from './reader';
import {createdIssue,createdIssueSchema,restIssueCreateBody,restIssueSchema,writeFields} from './rest-fields';
import {Issues} from './service';

const envelope = z.object({issueUpdates:z.array(z.unknown()).min(1).max(50)}).strict();
export const restBulkCreateBody = envelope.extend({issueUpdates:restIssueCreateBody.array().min(1).max(50)});
export const restBulkFetchResponse = z.object({
  issues:restIssueSchema.array(),
  issueErrors:z.array(errorSchema.extend({issueIdOrKey:z.string()})),
}).strict();
export const restBulkCreateResponse = z.object({
  issues:createdIssueSchema.array(),
  errors:z.array(z.object({failedElementNumber:taskcupNumber().int().nonnegative(),status:taskcupNumber().int(),elementErrors:errorSchema})),
}).strict();

type CreateInput = z.output<typeof restIssueCreateBody>;
@Injectable()
export class RestIssueCreation {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(IssueReader) private readonly reader:IssueReader,
    @Inject(Issues) private readonly issues:Issues,
  ) {}

  async project(actor:Actor,input:CreateInput,client:Pick<Transaction['client'],'query'> = this.db.pool) {
    const {project} = input.fields;
    const visible = this.access.accessibleProjects(actor,'project.view','read');
    const [column,ref] = 'id' in project
      ? [restId.safeParse(project.id).success ? 'rest_id' : 'id',project.id]
      : ['key',project.key];
    const {rows:[row]} = await client.query<{id:string}>(
      `SELECT p.id FROM projects p JOIN (${visible.sql}) allowed ON allowed.id=p.id
        WHERE p.${column}=$${visible.values.length+1}`,[...visible.values,ref],
    );
    if (!row) throw notFound();
    return row.id;
  }

  async createItem(actor:Actor, projectId:string, input:CreateInput, tx:Transaction) {
    await this.access.requireProject(actor,'issue.create',projectId,tx.client,undefined,'write');
    const {project:_project,...issueFields} = input.fields;
    const fields = await writeFields({...input,fields:issueFields},actor,this.reader,tx.client,projectId);
    if (fields.resolutionId !== undefined)
      throw new ApiError(400,'INVALID_INPUT','Resolution must be set on an issue transition');
    const values = Object.fromEntries(Object.entries({...fields,statusId:input.transition?.id})
      .filter(([,value])=>value!==undefined));
    const {id,result} = await this.issues.createInTransaction(tx,actor,projectId,
      values,undefined,{liveToken:true});
    if ('hiddenBySecurity' in result) return {result:{key:result.key},id};
    const external = (await restExternalIds(tx.client,'issues',[id])).get(id)!;
    return {result:createdIssue({id:external,key:result.key}),id};
  }

  create(actor:Actor, input:CreateInput) {
    return this.db.transaction(async tx=>{
      const projectId = await this.project(actor,input,tx.client);
      return (await this.createItem(actor,projectId,input,tx)).result;
    });
  }

}
