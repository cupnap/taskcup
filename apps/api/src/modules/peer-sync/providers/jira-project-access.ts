import {z} from 'zod';
import type {SourceProject} from '../project-source';
import type {PeerTransport} from '../remote-transport';
import {jiraProjectId} from './jira-project-http';
import {read} from './source-http';

const classic=z.object({id:jiraProjectId,key:z.string(),style:z.literal('classic')});
const permissions=z.object({permissions:z.object({ADMINISTER:z.object({havePermission:z.literal(true)})})});
const emptySchemes=z.object({startAt:z.literal(0),total:z.literal(0),isLast:z.literal(true),values:z.tuple([])});

// Only an exhaustive classic-project mapping can prove there is no issue security scheme.
// https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-security-schemes/
export async function allowsMissingIssueSecurity(transport:PeerTransport,project:SourceProject) {
  if (project.confirmedUnrestricted) return true;
  const id=read(jiraProjectId,project.id);
  const local=await evidence(transport,'/project/'+id,classic);
  if (!local || local.id!==id || local.key!==project.key) return false;
  if (!await evidence(transport,'/mypermissions?permissions=ADMINISTER',permissions)) return false;
  return Boolean(await evidence(transport,'/issuesecurityschemes/project?projectId='+id+'&startAt=0&maxResults=1',emptySchemes));
}

async function evidence<S extends z.ZodType>(transport:PeerTransport,path:string,schema:S):Promise<z.output<S>|undefined> {
  const reply=await transport.readPage(path);
  if (reply.status!==200) return;
  try {
    const result=schema.safeParse(JSON.parse(reply.body.toString('utf8')));
    return result.success?result.data:undefined;
  } catch {return;}
}

export function securityReadable(security:unknown,allowMissing:boolean) {
  return security===null || security===undefined && allowMissing;
}
