import {z} from 'zod';
import {rejectedRecord} from '../project-reports';
import {SourceFailure,type RecordProblem,type SourceItem,type SourcePerson} from '../project-source';
import {azureAttachmentId} from './azure-devops-html';
import {count,identifier,timestamp} from './source-http';
import {sourcePerson} from './source-people';

export const workItemId=z.number().int().positive().max(2147483647);
// IdentityRef: a missing flag is absent, never null. Deactivated and deleted identities say so explicitly.
export const identityRef=z.object({id:identifier,displayName:z.string().optional(),uniqueName:z.string().optional(),
  inactive:z.boolean().optional(),isDeletedInOrigin:z.boolean().optional()}).transform(({id,displayName,uniqueName,inactive,isDeletedInOrigin}):SourcePerson=>
  sourcePerson({id:id.toLowerCase(),names:[displayName,uniqueName],email:uniqueName,active:inactive!==true && isDeletedInOrigin!==true}));
const relation=z.object({rel:z.string().min(1).max(255),url:z.string().max(2048),attributes:z.record(z.string(),z.unknown()).optional()});
export const workItemShape=z.object({id:workItemId,rev:count,fields:z.record(z.string(),z.unknown()),relations:z.array(relation).optional()});
export type WorkItem=z.infer<typeof workItemShape>;

const workItemPath=/\/_apis\/wit\/workItems\/(\d{1,10})$/iu;
function linkedId(url:string) {
  try {
    const id=Number(workItemPath.exec(new URL(url).pathname)?.[1]);
    return workItemId.safeParse(id).success?String(id):undefined;
  } catch {return;}
}

export function parentId(item:WorkItem) {
  const parents=(item.relations??[]).filter(row=>row.rel==='System.LinkTypes.Hierarchy-Reverse').map(row=>linkedId(row.url));
  if (parents.some(id=>id===undefined) || parents.length>1) throw Error('Unreadable parent');
  return parents[0];
}

export function workItemLinks(item:WorkItem) {
  return (item.relations??[]).flatMap(row=>{
    if (row.rel.startsWith('System.LinkTypes.Hierarchy-')) return [];
    const other=linkedId(row.url);
    if (!other) return [];
    const type=row.rel.replace(/-(?:Forward|Reverse)$/u,'');
    return [{type:{id:type,name:type.slice(type.lastIndexOf('.')+1)},inward:row.rel.endsWith('-Reverse'),other}];
  });
}

const fileAttributes=z.object({name:identifier,resourceSize:count,resourceCreatedDate:timestamp.optional(),
  resourceModifiedDate:timestamp.optional(),authorizedDate:timestamp.optional()});
const mediaTypes=new Map(Object.entries({png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp',
  bmp:'image/bmp',svg:'image/svg+xml',pdf:'application/pdf',txt:'text/plain',log:'text/plain',md:'text/markdown',csv:'text/csv',
  json:'application/json',xml:'application/xml',zip:'application/zip',
  docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation'}));
export function mediaType(name:string) {
  return mediaTypes.get(name.slice(name.lastIndexOf('.')+1).toLowerCase())??'application/octet-stream';
}

export type AzureFile=Extract<SourceItem,{kind:'attachment'}>;
// Attachment relations have no uploader; the revision author is not necessarily the uploader.
export function workItemFiles(item:WorkItem) {
  const problems:RecordProblem[]=[],files=new Map<string,AzureFile>();
  for (const row of item.relations??[]) {
    if (row.rel!=='AttachedFile') continue;
    const id=azureAttachmentId(row.url);
    const attributes=fileAttributes.safeParse(row.attributes);
    const created=attributes.success?attributes.data.resourceCreatedDate??attributes.data.authorizedDate:undefined;
    if (!id || !attributes.success || !created) {
      const remoteId=id??'row-'+String(problems.length+1);
      problems.push(rejectedRecord(remoteId,attributes.error??new SourceFailure('invalid-response')));
      continue;
    }
    const {name,resourceSize:size,resourceModifiedDate}=attributes.data;
    files.set(id,{kind:'attachment',id,name,size,mediaType:mediaType(name),created,updated:resourceModifiedDate??created,author:null});
  }
  return {files,problems};
}
