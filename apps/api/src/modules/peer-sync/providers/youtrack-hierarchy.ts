import {z} from 'zod';
import {SourceFailure,type SourceIssueIdentity,type SourceProject,type SourceValue} from '../project-source';
import {typeLevel} from './youtrack-environment';
import {assignRoles,definitionFields,elementValue,fallbackType,fieldDefinition,privateField,valueFields} from './youtrack-fields';
import {entityId,limited,visibility,visibilityFields,type YouTrackClient} from './youtrack-http';
import {wholeIssue} from './youtrack-nested';
import {hierarchyPlacements,type HierarchyNode} from './source-hierarchy';

export type YouTrackPlacement={type:SourceValue;parent:SourceIssueIdentity|null};
const maxDepth=20;
const readableKey=z.string().max(266).regex(/^[A-Za-z][A-Za-z0-9_]*-[1-9][0-9]{0,9}$/u).transform(key=>key.toUpperCase());
const linked=z.object({id:entityId,idReadable:readableKey});
const node=z.object({id:entityId,idReadable:readableKey,project:z.object({id:entityId}),visibility,
  parent:z.object({issues:z.array(linked).nullish()}).nullish(),
  customFields:z.array(z.object({value:z.unknown(),projectCustomField:z.object({isPublic:z.boolean().nullish(),field:fieldDefinition}).nullish()})).nullish()});
const customFields='value('+valueFields+'),projectCustomField(isPublic,field('+definitionFields+'))';
const nodeFields=['id','idReadable','project(id)','visibility('+visibilityFields+')','parent(issues(id,idReadable))','customFields('+customFields+')'].join(',');

export function issueType(fields:z.infer<typeof node>['customFields']) {
  const definitions=(fields??[]).flatMap(f=>f.projectCustomField?[{...f.projectCustomField.field,value:privateField(f.projectCustomField)?null:f.value}]:[]);
  const id=[...assignRoles(definitions)].find(([,role])=>role==='type')?.[0];
  return elementValue(definitions.find(d=>d.id===id)?.value);
}

// An old issue can hold several "subtask of" links; the first one is its parent.
export function firstParent(raw:{parent?:{issues?:{id:string;idReadable:string}[]|null}|null}) {
  const parent=raw.parent?.issues?.[0];
  return parent?{id:parent.id,key:parent.idReadable.toUpperCase()}:null;
}

async function readNode(client:YouTrackClient,id:string) {
  try {
    const raw=await client.get('issues/'+encodeURIComponent(id),new URLSearchParams({fields:nodeFields}));
    return node.safeParse(await wholeIssue(client,raw,{customFields})).data;
  }
  catch (error) {
    if (error instanceof SourceFailure && error.reason==='unavailable') return;
    throw error;
  }
}

// Parents in other projects, limited parents and missing ones stay outside: the issue keeps its reference and its own level.
export async function youtrackPlacements(client:YouTrackClient,project:SourceProject,rows:unknown[]) {
  const nodes=new Map<string,HierarchyNode>(),keys=new Map<string,string>(),outside=new Set<string>(),owned=new Map<string,SourceIssueIdentity|null>();
  const add=(row:z.infer<typeof node>)=>{
    const type=issueType(row.customFields);
    if (row.project.id!==project.id || limited(row.visibility) || type===undefined) {outside.add(row.id);return;}
    const parent=firstParent(row),value=type??fallbackType;
    nodes.set(row.id,{type:value,level:typeLevel(value.name)??'standard',parent:parent?.id??null});
    keys.set(row.id,row.idReadable);
    return parent;
  };
  for (const raw of rows) {
    const row=node.safeParse(raw).data;
    if (row) owned.set(row.id,add(row)??null);
  }
  for (let depth=0;depth<maxDepth;depth++) {
    const wanted=[...new Set([...nodes.values()].flatMap(n=>n.parent && !nodes.has(n.parent) && !outside.has(n.parent)?[n.parent]:[]))];
    if (!wanted.length) break;
    for (const id of wanted) {
      const row=await readNode(client,id);
      if (row?.id===id) add(row);
      else outside.add(id);
    }
  }
  const place=hierarchyPlacements(nodes);
  const result=new Map<string,YouTrackPlacement>();
  for (const [id,own] of owned) {
    const placed=place(id);
    if (!placed) continue;
    result.set(id,{type:placed.type,parent:placed.parent?{id:placed.parent,key:keys.get(placed.parent)!}:own});
  }
  return result;
}
