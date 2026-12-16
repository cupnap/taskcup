import {z} from 'zod';
import type {SourceIssue,SourceIssueIdentity,SourceProject,SourceRenderContext,SourceValue} from '../project-source';
import {convertAzureHtml} from './azure-devops-html';
import {azureFieldValues} from './azure-devops-fields';
import {identityRef,parentId,workItemFiles,workItemLinks,type WorkItem} from './azure-devops-records';
import {count,identifier,timestamp} from './source-http';

export type AzurePlacement={type:SourceValue;parent:SourceIssueIdentity|null};
export type AzureRendering=SourceRenderContext & {baseUrl:string;placements?:ReadonlyMap<string,AzurePlacement>};
type Available=Extract<SourceIssue,{availability:'available'}>;
const coreFields=z.object({
  'System.TeamProject':identifier,'System.Title':z.string().min(1),'System.WorkItemType':identifier,'System.State':identifier,
  'System.CreatedDate':timestamp,'System.ChangedDate':timestamp,'System.CreatedBy':identityRef.optional(),'System.AssignedTo':identityRef.optional(),
  'System.Tags':z.string().optional(),'System.CommentCount':count.optional(),'System.AreaId':count.optional(),'System.IterationId':count.optional(),
  'System.Description':z.string().optional(),'Microsoft.VSTS.TCM.ReproSteps':z.string().optional(),
  'Microsoft.VSTS.Common.Priority':z.number().int().safe().optional(),
  'Microsoft.VSTS.Scheduling.DueDate':timestamp.optional(),'Microsoft.VSTS.Scheduling.TargetDate':timestamp.optional(),
});

export const projectMember=(item:WorkItem,projectName:string)=>
  typeof item.fields['System.TeamProject']==='string' && item.fields['System.TeamProject'].toLowerCase()===projectName.toLowerCase();

export const issueKey=(project:SourceProject,id:string|number)=>project.key+'-'+String(id);

function tags(value:string|undefined) {
  return [...new Set((value??'').split(';').map(tag=>tag.trim()).filter(Boolean))];
}

// Bugs in the Agile, Scrum and CMMI processes keep their text in Repro Steps.
function description(f:z.infer<typeof coreFields>,context:AzureRendering) {
  return convertAzureHtml(f['System.Description']?.trim()?f['System.Description']:f['Microsoft.VSTS.TCM.ReproSteps'],context);
}

function environment(item:WorkItem,f:z.infer<typeof coreFields>,context:AzureRendering) {
  const env=context.environment;
  if (!env) return;
  const area=String(f['System.AreaId']),iteration=String(f['System.IterationId']);
  return {...azureFieldValues(item.fields,env,context),
    ...env.components && {components:env.components.some(c=>c.id===area)?[area]:[]},
    ...env.sprints && {sprints:env.sprints.some(s=>s.id===iteration)?[iteration]:[]}};
}

// The day Taskcup shows for a due moment; writing a new day keeps the zone this reading puts the moment in. The date
// picker stores midnight in the user's time zone as UTC, so the nearest UTC midnight is the picked day.
export const azureDueDay=(due:string)=>new Date(Date.parse(due)+12*60*60*1000).toISOString().slice(0,10);

export function azureIssue(item:WorkItem,project:SourceProject,context:AzureRendering):Available {
  const f=coreFields.parse(item.fields);
  const id=String(item.id),parent=parentId(item);
  const author=f['System.CreatedBy']??null,priority=f['Microsoft.VSTS.Common.Priority'];
  const due=f['Microsoft.VSTS.Scheduling.DueDate']??f['Microsoft.VSTS.Scheduling.TargetDate'];
  const {files}=workItemFiles(item);
  const env=environment(item,f,context);
  const placed=context.placements?.get(id);
  return {id,key:issueKey(project,id),availability:'available',...env && {environment:env},...author && {participants:[author]},
    ...context.previewDetails && {previewItems:{attachment:[...files.values()]}},
    title:f['System.Title'],description:description(f,context),dueDate:due?azureDueDay(due):null,
    created:f['System.CreatedDate'],updated:f['System.ChangedDate'],author,creator:author,assignee:f['System.AssignedTo']??null,
    type:placed?.type??{id:f['System.WorkItemType'],name:f['System.WorkItemType']},status:{id:f['System.State'],name:f['System.State']},
    priority:priority===undefined?null:{id:String(priority),name:String(priority)},
    parent:placed?placed.parent:parent?{id:parent,key:issueKey(project,parent)}:null,labels:tags(f['System.Tags']),
    comments:f['System.CommentCount']??0,attachments:files.size,worklogs:0,
    links:workItemLinks(item).map(link=>({type:link.type,inward:link.inward,other:{id:link.other,key:issueKey(project,link.other)}}))};
}
