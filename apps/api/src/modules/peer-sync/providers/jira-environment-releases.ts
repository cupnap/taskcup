import {z} from 'zod';
import type {SourceIssueEnvironment,SourceEnvironment} from '../project-environment';
import type {SourceProject} from '../project-source';
import type {PeerTransport} from '../remote-transport';
import {jiraProjectId} from './jira-project-http';
import {count,identifier,invalid,pageResponse,read} from './source-http';

const entity=z.object({id:identifier,name:identifier,description:z.string().nullish()});
const component=entity.extend({archived:z.boolean().optional()});
const version=component.extend({released:z.boolean(),archived:z.boolean(),startDate:z.string().date().nullish(),releaseDate:z.string().date().nullish()});

async function catalogue<T>(transport:PeerTransport,project:SourceProject,kind:'version'|'component',schema:z.ZodType<T>) {
  const values:T[]=[];
  const shape=z.object({startAt:count,isLast:z.boolean(),values:z.array(schema)});
  let startAt=0;
  for (;;) {
    const path='/project/'+read(jiraProjectId,project.id)+'/'+kind+'?maxResults=100&startAt='+startAt;
    const page=read(shape,await pageResponse(transport,path));
    if (page.startAt!==startAt || (!page.isLast && !page.values.length)) throw invalid();
    values.push(...page.values);
    if (page.isLast) return values;
    startAt+=page.values.length;
  }
}
export async function jiraReleases(transport:PeerTransport,project:SourceProject):Promise<Pick<SourceEnvironment,'versions'|'components'>> {
  const versions=await catalogue(transport,project,'version',version);
  const components=await catalogue(transport,project,'component',component);
  const description=<T extends {description?:string|null}>(item:T)=>{
    const {description,...rest}=item;
    return {...rest,...description!=null&&{description}};
  };
  return {versions:versions.map(description),components:components.map(description)};
}
export function jiraReleaseValues(raw:unknown):SourceIssueEnvironment {
  const fields=read(z.record(z.string(),z.unknown()),raw);
  const result:SourceIssueEnvironment={};
  for (const [source,kind] of [['fixVersions','fixVersions'],['versions','affectedVersions'],['components','components']] as const) {
    if (fields[source]==null) continue;
    const refs=read(z.array(z.object({id:identifier.nullish()}).nullable()),fields[source]);
    result[kind]=[...new Set(refs.flatMap(item=>item?.id?[item.id]:[]))];
  }
  return result;
}
