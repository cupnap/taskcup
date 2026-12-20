import {z} from 'zod';
import {SourceFailure,type SourceDescription,type SourceIssueIdentity,type SourcePatch,type SourceProject,type WritableField} from '../project-source';
import type {AzureDevOpsClient} from './azure-devops-http';
import {azureDueDay,visibleWorkItem} from './azure-devops-issue';
import {markdownField} from './azure-devops-text';
import {count,identifier,invalid,read,timestamp} from './source-http';
import {dueTime,replyFields,shiftedDue,sourceHtml,sourceMarkdown,writeRefused,writtenText,type FileAddress} from './writeback-text';

export const azureWritableFields:readonly WritableField[]=['title','description','dueDate'];
const title='System.Title',description='System.Description',reproSteps='Microsoft.VSTS.TCM.ReproSteps';
const dueDate='Microsoft.VSTS.Scheduling.DueDate',targetDate='Microsoft.VSTS.Scheduling.TargetDate';
// A day without a previous moment is written an hour before noon UTC: its nearest UTC midnight is that day, and the
// date picker shows that day from UTC-11 to UTC+12.
export const azureNewDue=(date:string)=>new Date(Date.parse(dueTime(null,date))-60*60*1000).toISOString();
const currentFields=z.object({'System.TeamProject':identifier,'System.WorkItemType':identifier,
  [description]:z.string().optional(),[reproSteps]:z.string().optional(),[dueDate]:timestamp.optional(),[targetDate]:timestamp.optional()});
const writtenItem=z.object({rev:count});
const typeList=z.object({value:z.array(z.object({name:identifier,fields:z.array(z.object({referenceName:identifier})).optional()}))});
type Fields=z.infer<typeof currentFields>;
type Operation={op:'test'|'add'|'remove';path:string;value?:unknown};

// https://learn.microsoft.com/rest/api/azure/devops/wit/attachments: an image in rich text points to the attachment by its id.
const attachmentAddress=(base:string):FileAddress=>file=>file.reference
  ?base+'/_apis/wit/attachments/'+encodeURIComponent(file.reference)+'?fileName='+encodeURIComponent(file.name):undefined;
export const azureDescription=(description:SourceDescription,base:string)=>sourceHtml(description,attachmentAddress(base));
export const azureMarkdown=(description:SourceDescription,base:string)=>sourceMarkdown(description,attachmentAddress(base));

async function typeFields(client:AzureDevOpsClient,project:SourceProject,type:string) {
  const {value}=read(typeList,await client.json(client.url(project.id,'wit/workitemtypes')));
  const found=value.find(entry=>entry.name.toLowerCase()===type.toLowerCase());
  if (!found) throw invalid();
  return new Set(found.fields?.map(field=>field.referenceName));
}

// A field the item already uses is written in place; an empty item takes the first field its type defines, in the
// order of `empty`. The reader takes the used fields in the order of `used`.
async function choose(fields:Fields,used:string[],empty:string[],load:()=>Promise<Set<string>>,field:string) {
  const filled=used.find(name=>typeof fields[name as keyof Fields]==='string' && String(fields[name as keyof Fields]).trim());
  if (filled) return filled;
  const defined=await load();
  const found=empty.find(name=>defined.has(name));
  if (!found) throw writeRefused(field+':missing-field');
  return found;
}

// A Bug form shows Repro Steps and hides Description, so a type that has Repro Steps receives a new text there.
const descriptionFields=(fields:Fields,load:()=>Promise<Set<string>>)=>choose(fields,[description,reproSteps],[reproSteps,description],load,'description');
const dueFields=(fields:Fields,load:()=>Promise<Set<string>>)=>choose(fields,[dueDate,targetDate],[dueDate,targetDate],load,'dueDate');

// Azure DevOps has no permission query for a single area; the first write reports a missing scope or permission.
export async function writeAzureWorkItem(client:AzureDevOpsClient,project:SourceProject,issue:SourceIssueIdentity,patch:SourcePatch,
  revision?:string) {
  if (patch.title===undefined && patch.description===undefined && patch.dueDate===undefined) return;
  const item=await visibleWorkItem(client,project,issue),fields=read(currentFields,item.fields);
  if (revision!==undefined && revision!==String(item.rev)) throw new SourceFailure('retry');
  let defined:Promise<Set<string>>|undefined;
  const load=()=>defined??=typeFields(client,project,fields['System.WorkItemType']);
  const operations:Operation[]=[{op:'test',path:'/rev',value:item.rev}];
  if (patch.title!==undefined) operations.push({op:'add',path:'/fields/'+title,value:patch.title});
  let text:{field:string;value:string}|undefined;
  if (patch.description) {
    const name=await descriptionFields(fields,load),markdown=markdownField(item,name);
    text={field:name,value:(markdown?azureMarkdown:azureDescription)(patch.description,client.base)};
    operations.push({op:'add',path:'/fields/'+name,value:text.value});
    // https://devblogs.microsoft.com/devops/markdown-support-arrives-for-work-items/: a text without its format is HTML.
    if (markdown) operations.push({op:'add',path:'/multilineFieldsFormat/'+name,value:'Markdown'});
  }
  if (patch.dueDate===null) {
    for (const name of [dueDate,targetDate]) if (fields[name as keyof Fields]!==undefined) operations.push({op:'remove',path:'/fields/'+name});
  } else if (patch.dueDate!==undefined) {
    const name=await dueFields(fields,load);
    const previous=fields[name as typeof dueDate];
    operations.push({op:'add',path:'/fields/'+name,value:previous?shiftedDue(previous,azureDueDay(previous),patch.dueDate):azureNewDue(patch.dueDate)});
  }
  if (operations.length===1) return;
  const reply=await client.patch(client.url(project.id,'wit/workitems/'+String(item.id)),operations);
  const written=writtenItem.safeParse(reply),shown=replyFields(replyFields(reply).fields);
  return {...written.success&&{revision:String(written.data.rev)},title:writtenText(patch.title,shown[title]),
    description:writtenText(text?.value,text && shown[text.field])};
}
