import {z} from 'zod';
import {parseRecords} from '../project-records';
import type {SourcePage,SourceProject} from '../project-source';
import type {AzureDevOpsClient} from './azure-devops-http';
import {count,identifier,nextOffset,offset,read} from './source-http';

const pageSize=100;
// The site's default key format: a letter, then letters or digits, ten characters at most.
const keyShape=/^[A-Z][A-Z0-9]{1,9}$/u;
const projectShape=z.object({id:z.string().uuid(),name:identifier,abbreviation:z.string().optional()});
const page=z.object({count,value:z.array(z.unknown()).max(pageSize)});

function words(name:string) {
  return name.normalize('NFKD').replace(/\p{M}/gu,'').toUpperCase().split(/[^A-Z0-9]+/u).filter(Boolean);
}

// Azure DevOps projects have names, not keys. Derive a stable Taskcup key from the name.
export function azureProjectKey(project:{id:string;name:string;abbreviation?:string}) {
  const parts=words(project.name);
  const candidates=[project.abbreviation?.toUpperCase(),parts.length>1?parts.map(part=>part[0]).join('').slice(0,10):undefined,
    parts.join('').slice(0,10)];
  return candidates.find(candidate=>candidate && keyShape.test(candidate))??'ADO'+project.id.replace(/-/gu,'').slice(0,7).toUpperCase();
}

export async function azureProjects(client:AzureDevOpsClient,cursor:string|null):Promise<SourcePage<SourceProject>> {
  const skip=offset(cursor);
  const params={'$top':String(pageSize),'$skip':String(skip),stateFilter:'wellFormed'};
  const data=read(page,await client.json(client.url(null,'projects',params)));
  const parsed=parseRecords(data.value,raw=>{
    const project=read(projectShape,raw);
    return {id:project.id.toLowerCase(),key:azureProjectKey(project),name:project.name};
  });
  return {items:parsed.items,...parsed.problems.length>0 && {problems:parsed.problems},
    next:nextOffset(skip,data.value.length,data.value.length===pageSize)};
}
