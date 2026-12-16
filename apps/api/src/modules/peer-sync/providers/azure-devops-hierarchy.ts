import type {SourceProject} from '../project-source';
import type {AzureDevOpsClient} from './azure-devops-http';
import {azureTypeLevels} from './azure-devops-environment';
import {issueKey,projectMember,type AzurePlacement} from './azure-devops-issue';
import {parentId,workItemShape,type WorkItem} from './azure-devops-records';
import {hierarchyPlacements,type HierarchyNode} from './source-hierarchy';

const maxDepth=20;

function typeName(item:WorkItem) {
  const value=item.fields['System.WorkItemType'];
  return typeof value==='string'?value:undefined;
}

function safeParent(item:WorkItem) {
  try {return parentId(item);} catch {return;}
}

// Hierarchy links cross projects. A parent in another project, or one the token cannot read, is outside the transfer:
// the issue stays at the top and keeps a reference that is not a key of this project.
export async function azurePlacements(client:AzureDevOpsClient,project:SourceProject,projectName:string,items:WorkItem[],
  read:(ids:number[])=>Promise<unknown[]>) {
  const levels=await azureTypeLevels(client,project);
  const nodes=new Map<string,HierarchyNode>(),outside=new Set<string>();
  const add=(item:WorkItem)=>{
    const type=typeName(item);
    if (!type || !projectMember(item,projectName)) {outside.add(String(item.id));return;}
    nodes.set(String(item.id),{type:{id:type,name:type},level:levels.get(type)??'standard',parent:safeParent(item)??null});
  };
  for (const item of items) add(item);
  for (let depth=0;depth<maxDepth;depth++) {
    const wanted=[...new Set([...nodes.values()].flatMap(node=>node.parent && !nodes.has(node.parent) && !outside.has(node.parent)?[node.parent]:[]))];
    if (!wanted.length) break;
    const found=new Set<string>();
    for (const raw of await read(wanted.map(Number))) {
      const row=workItemShape.safeParse(raw);
      if (!row.success || !wanted.includes(String(row.data.id))) continue;
      found.add(String(row.data.id));
      add(row.data);
    }
    for (const id of wanted) if (!found.has(id)) outside.add(id);
  }
  const place=hierarchyPlacements(nodes);
  const result=new Map<string,AzurePlacement>();
  for (const item of items) {
    const id=String(item.id),placed=place(id),own=nodes.get(id);
    if (!placed || !own) continue;
    const parent=placed.parent?{id:placed.parent,key:issueKey(project,placed.parent)}:own.parent?{id:own.parent,key:'#'+own.parent}:null;
    result.set(id,{type:placed.type,parent});
  }
  return result;
}
