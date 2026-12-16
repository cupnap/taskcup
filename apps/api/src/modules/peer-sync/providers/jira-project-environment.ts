import {canonicalJson} from '@taskcup/shared';
import {z} from 'zod';
import type {SourceEnvironment,SourceStatus,SourceType} from '../project-environment';
import type {SourceProject} from '../project-source';
import type {PeerTransport} from '../remote-transport';
import {jiraFields} from './jira-environment-fields';
import {jiraReleases} from './jira-environment-releases';
import {jiraAgileEnvironment} from './jira-environment-sprints';
import {jiraProjectId} from './jira-project-http';
import {identifier,pageResponse,read,sourceEnum} from './source-http';

const entity=z.object({id:identifier,name:identifier});
const issueType=entity.extend({untranslatedName:identifier.nullish(),subtask:z.boolean().optional(),hierarchyLevel:z.number().int().nullish()});
const statusGroup=entity.extend({subtask:z.boolean().optional(),
  statuses:z.array(entity.extend({statusCategory:z.object({key:sourceEnum(['new','indeterminate','done','undefined'],'undefined')})}))});
async function classification(transport:PeerTransport,project:SourceProject):Promise<Pick<SourceEnvironment,'types'|'statuses'>> {
  const projectId=read(jiraProjectId,project.id);
  const groups=read(z.array(statusGroup),await pageResponse(transport,'/project/'+projectId+'/statuses'));
  const catalogue=read(z.array(issueType),await pageResponse(transport,'/issuetype/project?projectId='+projectId));
  // The status groups use site names and omit hierarchyLevel. Join only by stable Jira id.
  const types=new Map<string,SourceType>();
  for (const {id,name,subtask} of groups) types.set(id,{id,name,level:subtask?'subtask':'unknown'});
  for (const {id,name,untranslatedName,subtask,hierarchyLevel} of catalogue) {
    const level=subtask || hierarchyLevel===-1?'subtask':hierarchyLevel===1?'epic':hierarchyLevel===0?'standard':'unknown';
    types.set(id,{id,name,level,...untranslatedName && untranslatedName!==name && {untranslatedName}});
  }
  const statuses=new Map<string,SourceStatus>();
  for (const group of groups) for (const {id,name,statusCategory} of group.statuses) {
    const category=statusCategory.key==='done'?'done':statusCategory.key==='indeterminate'?'in-progress':'todo';
    statuses.set(id,{id,name,category});
  }
  return {types:[...types.values()],statuses:[...statuses.values()]};
}

export async function jiraEnvironment(transport:PeerTransport,project:SourceProject):Promise<SourceEnvironment> {
  const catalogue=await classification(transport,project);
  return {...catalogue,...await jiraAgileEnvironment(transport,project,await jiraFields(transport,project)),...await jiraReleases(transport,project)};
}

export async function refreshJiraClassification(transport:PeerTransport,project:SourceProject,current:SourceEnvironment) {
  const next=await classification(transport,project);
  if (canonicalJson(next)===canonicalJson({types:current.types,statuses:current.statuses})) return;
  return {...current,...next};
}
