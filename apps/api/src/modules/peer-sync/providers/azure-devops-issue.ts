import {z} from 'zod';
import {SourceFailure,type SourceIssue,type SourceIssueIdentity,type SourceProject,type SourceRenderContext,type SourceValue} from '../project-source';
import {numericId} from './azure-devops-comments';
import {azureFieldValues} from './azure-devops-fields';
import type {AzureDevOpsClient} from './azure-devops-http';
import {descriptionImages} from './azure-devops-images';
import {azureWebLinks,workItemLinks} from './azure-devops-links';
import {identityRef,parentId,workItemFiles,workItemShape,type WorkItem} from './azure-devops-records';
import {count,identifier,read,timestamp} from './source-http';
import {convertWorkItemText,workItemText} from './azure-devops-text';
import {mergeState} from './writeback-text';
import {sourceLabels} from './source-labels';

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
  const {files}=workItemFiles(item),{links:webLinks,...unlinked}=azureWebLinks(item,context.baseUrl),comments=f['System.CommentCount']??0;
  const shown=new Set(descriptionImages(item,project,context.baseUrl).map(image=>image.id).filter(id=>!files.has(id))).size;
  const env=environment(item,f,context),{text='',markdown}=workItemText(item);
  const placed=context.placements?.get(id);
  return {id,key:issueKey(project,id),availability:'available',...env && {environment:env},...author && {participants:[author]},
    ...context.previewDetails && !shown && !comments && {previewItems:{attachment:[...files.values()]}},
    title:f['System.Title'],description:convertWorkItemText(item,context),dueDate:due?azureDueDay(due):null,
    created:f['System.CreatedDate'],updated:f['System.ChangedDate'],author,creator:author,assignee:f['System.AssignedTo']??null,
    type:placed?.type??{id:f['System.WorkItemType'],name:f['System.WorkItemType']},status:{id:f['System.State'],name:f['System.State']},
    priority:priority===undefined?null:{id:String(priority),name:String(priority)},
    parent:placed?placed.parent:parent?{id:parent,key:issueKey(project,parent)}:null,...sourceLabels((f['System.Tags']??'').split(';')),
    // Pictures of comments are known only after the comments are read: one stands for them, so the files are read too. Web links come with the files.
    comments,attachments:files.size+shown+webLinks.length||Math.min(comments,1),worklogs:0,
    links:workItemLinks(item).map(link=>({type:link.type,inward:link.inward,other:{id:link.other,key:issueKey(project,link.other)}})),...unlinked,
    ...mergeState(context,{markup:markdown?'markdown':'html',text,address:href=>new URL(href,context.baseUrl+'/').href},String(item.rev))};
}

// A work item still under the name it was found under is still in the project: `team` is that name, and saves a request.
export async function visibleWorkItem(client:AzureDevOpsClient,project:SourceProject,issue:SourceIssueIdentity,team?:string):Promise<WorkItem> {
  const id=read(numericId,issue.id);
  const item=read(workItemShape,await client.json(client.url(project.id,'wit/workitems/'+id,{'$expand':'Relations'})));
  if (String(item.id)!==id || !(team && projectMember(item,team)) && !projectMember(item,await client.projectName(project.id))) throw new SourceFailure('unavailable');
  return item;
}
