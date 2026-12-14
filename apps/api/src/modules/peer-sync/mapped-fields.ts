import {taskcupUnion,taskcupRecord,taskcupNumber,checkDocument,documentToMarkdown,idSchema,type Actor,type PeerSyncFieldMapping} from '@taskcup/shared';
import {z} from 'zod';
import type {AccessService} from '../../core';
import {presentIssueExtensions,type FoundIssue,type IssueConnection} from '../issues';

const value=taskcupUnion([z.string().max(20_000),z.array(z.string().max(100)).max(300),taskcupNumber().finite(),z.boolean()]).nullable();
export const mappedValuesSchema=taskcupRecord(z.string(),value);
export type MappedValue=z.infer<typeof value>;
export type MappedValues=Record<string,MappedValue>;
const collection=new Set(['components','fixVersions','affectedVersions']);
const customKey='customFields.';
const componentValues=z.array(z.object({id:idSchema}));

export async function readTaskcupMapped(client:IssueConnection,access:AccessService,actor:Actor,issue:FoundIssue,fields:readonly string[]) {
  const keys=new Set(fields.map(field=>field.split('.')[0]!));
  const [present]=await presentIssueExtensions([issue],actor,client,access,false,keys);
  const extensions=present!.extensions??{};
  const custom=fields.filter(field=>field.startsWith(customKey)).map(field=>field.slice(customKey.length));
  const visibleCustom=custom.length?await client.query<{id:string}>(`
    SELECT d.id FROM customfield_definitions d WHERE d.id=ANY($1::uuid[])
    AND d.kind NOT IN ('project','hidden-switch','readonly') AND customfield_visible(d,$2,$3)`,
  [custom,issue.projectId,issue.typeId]):undefined;
  const values:MappedValues={};
  const visible=new Set(visibleCustom?.rows.map(row=>row.id));
  const rawCustom=extensions.customFields;
  const customValues=rawCustom && typeof rawCustom==='object'?rawCustom as Record<string,unknown>:{};
  const mayReadComponents=keys.has('components') && await access.can(actor,'components.view',{projectId:issue.projectId,issueId:issue.id},client,'read');
  for (const field of fields) {
    let input:unknown;
    if (field==='typeId') input=issue.typeId;
    else if (field==='assigneeId') input=issue.assigneeId;
    else if (field==='parentId') {
      if (issue.parentId) {
        const scope=access.visibleIssues(actor);
        const parent=await client.query(`SELECT FROM (${scope.sql}) i WHERE i.id=$${scope.values.length+1} AND i.security_level_id IS NULL`,
          [...scope.values,issue.parentId]);
        if (!parent.rowCount) continue;
      }
      input=issue.parentId;
    }
    else if (field==='resolutionId') {
      const {rows:[row]}=await client.query<{id:string|null}>('SELECT resolution_id AS id FROM issues WHERE id=$1',[issue.id]);
      input=row?.id;
    } else if (field==='components') {
      if (!mayReadComponents) continue;
      const components=componentValues.safeParse(extensions.components??[]);
      input=components.success?components.data.map(({id})=>id):undefined;
    } else if (field.startsWith(customKey)) {
      const id=field.slice(customKey.length);
      if (!visible.has(id)) continue;
      const customValue=customValues[id];
      const document=checkDocument(customValue);
      input=document.ok?documentToMarkdown(document.document):customValue??null;
    } else input=extensions[field]??(collection.has(field)?[]:null);
    const parsed=value.safeParse(input);
    if (parsed.success) values[field]=parsed.data;
  }
  return values;
}

export function taskcupMappedPatch(values:MappedValues|undefined) {
  const fields:Record<string,unknown>={};
  const extensions:Record<string,unknown>={};
  const custom:MappedValues={};
  for (const [field,input] of Object.entries(values??{})) {
    if (['typeId','assigneeId','parentId','resolutionId'].includes(field)) fields[field]=input;
    else if (field.startsWith(customKey)) custom[field.slice(customKey.length)]=input;
    else extensions[field]=input;
  }
  if (Object.keys(custom).length) extensions.customFields=custom;
  if (Object.keys(extensions).length) fields.extensions=extensions;
  return fields;
}

export function mappedValue(input:MappedValue,mapping:PeerSyncFieldMapping,direction:'taskcup'|'remote',aliases:PeerSyncFieldMapping['values']=[]) {
  if (input===null) return null;
  const values=[...mapping.values,...aliases];
  if (!values.length) return ['assigneeId','parentId'].includes(mapping.localField)?undefined:input;
  const source=direction==='remote'?'localId':'remoteId';
  const target=direction==='remote'?'remoteId':'localId';
  const map=new Map(values.map(row=>[row[source],row[target]]));
  if (Array.isArray(input)) {
    const converted=input.map(id=>map.get(id));
    if (converted.some(id=>id===undefined)) return;
    return converted as string[];
  }
  if (typeof input==='string') return map.get(input);
}
