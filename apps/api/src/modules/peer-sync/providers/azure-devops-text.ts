import {markdownHtml,markdownPictures} from '@taskcup/shared';
import type {SourceRenderContext,SourceText} from '../project-source';
import {azureAttachmentId,azureHtmlImages,convertAzureHtml} from './azure-devops-html';
import type {WorkItem} from './azure-devops-records';
import {markdownText} from './source-markdown';

type Texts=Pick<WorkItem,'fields'|'multilineFieldsFormat'>;
// Bugs in the Agile, Scrum and CMMI processes keep their text in Repro Steps.
const descriptionFields=['System.Description','Microsoft.VSTS.TCM.ReproSteps'];
// https://learn.microsoft.com/en-us/javascript/api/azure-devops-extension-api/workitem: the format of each multiline field, as a name or
// as a number of LargeTextCustomHtmlFormat. https://devblogs.microsoft.com/devops/markdown-support-arrives-for-work-items/: the default is
// HTML. Where the format is not told, a picture written as Markdown in a text without tags still tells it.
export function markdownField({fields,multilineFieldsFormat}:Texts,field:string) {
  const format=multilineFieldsFormat?.[field],text=fields[field];
  if (format!==undefined) return format===0 || typeof format==='string' && format.toLowerCase()==='markdown';
  return typeof text==='string' && !/<\/?[a-z]/iu.test(text) && markdownPictures(text).some(target=>/\/_apis\/wit\/attachments\//iu.test(target));
}

export function workItemText(item:Texts):{text?:string;markdown:boolean} {
  const read=(name:string)=>typeof item.fields[name]==='string'?item.fields[name]:undefined;
  const field=descriptionFields.find(name=>read(name)?.trim())??descriptionFields[1]!;
  return {text:read(field),markdown:markdownField(item,field)};
}

// Addresses of the pictures a description shows.
export function workItemPictures(item:Texts) {
  const {text,markdown}=workItemText(item);
  return markdown && text?[...markdownPictures(text),...azureHtmlImages(markdownHtml(text))]:azureHtmlImages(text);
}

export function convertWorkItemText(item:Texts,context:SourceRenderContext & {baseUrl:string}):SourceText {
  const {text,markdown}=workItemText(item);
  if (!markdown) return convertAzureHtml(text,context);
  return markdownText(text,(target,picture,warnings)=>{
    const id=azureAttachmentId(target,context.baseUrl),local=id && context.attachments?.get(id);
    if (local) return '/api/issues/'+context.projectKey+'-1/attachments/'+local;
    if (!id || !picture) return target;
    warnings.add('unmapped-attachment');
    return {text:picture.alt.trim()||id};
  });
}
