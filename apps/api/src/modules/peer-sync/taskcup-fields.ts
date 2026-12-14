import {taskcupRecord,issueDescriptionSchema,peerSyncLocalField,updateIssueFieldsSchema,type Actor} from '@taskcup/shared';
import {z} from 'zod';
import {ApiError,type Transaction} from '../../core';
import type {FoundIssue,Issues} from '../issues';
import {fieldRevisionSchema,patchVersionFields,peerTimestamp,peerVersionField,rememberTaskcupFieldOrigins,type FieldRevisions} from './field-versions';
import {mappedValuesSchema,taskcupMappedPatch} from './mapped-fields';
import type {PeerPatch} from './remote';

const issue=updateIssueFieldsSchema.shape;
export const taskcupFieldsInput=z.object({
  expectedVersion:peerTimestamp,
  fields:z.object({
    title:issue.title,description:issueDescriptionSchema.optional(),labels:issue.labels,dueDate:issue.dueDate,
    priority:issue.priorityId,status:issue.statusId,mapped:taskcupRecord(peerSyncLocalField,mappedValuesSchema.valueType).optional(),
  }).strict(),
  revisions:taskcupRecord(peerVersionField,fieldRevisionSchema),
}).strict().superRefine(({fields,revisions},ctx)=>{
  const names=patchVersionFields(fields);
  if (!names.length || names.length!==Object.keys(revisions).length ||
      names.some(name=>!Object.hasOwn(revisions,name)) ||
      Object.values(revisions).some(revision=>revision.updatedAt>Date.now()+5*60_000)) {
    ctx.addIssue({code:'custom',path:['revisions'],message:'Provide one valid source revision per synchronized field'});
  }
});

export async function applyTaskcupFields(tx:Transaction,issues:Issues,actor:Actor,target:string|{id:string;projectId:string},
  patch:PeerPatch,revisions:FieldRevisions,check:(issue:FoundIssue)=>Promise<void>) {
  const {description,priority,status,mapped,...fields}=patch;
  let issueId:string|undefined;
  await issues.update(actor,target,{
    ...fields,...taskcupMappedPatch(mapped),...description!==undefined&&{description},
    ...priority!==undefined&&{priorityId:priority},...status!==undefined&&{statusId:status},
  },{omitDetails:true,lockPermissions:true,resolveLockedFields:async (_tx,locked)=>{
    await check(locked);
    issueId=locked.id;
    return description===undefined?{}:{descriptionVersion:locked.descriptionVersion};
  }});
  if (!issueId) throw new ApiError(404,'NOT_FOUND','Issue not found');
  await rememberTaskcupFieldOrigins(tx.client,issueId,revisions);
}
