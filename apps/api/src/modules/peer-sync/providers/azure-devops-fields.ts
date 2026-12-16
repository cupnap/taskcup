import type {SourceEnvironment,SourceField,SourceFieldValue,SourceIssueEnvironment} from '../project-environment';
import type {SourceRenderContext} from '../project-source';
import {convertAzureHtml} from './azure-devops-html';
import {identityRef} from './azure-devops-records';

type Context=SourceRenderContext & {baseUrl:string};
const safeText=(value:string)=>value.replace(/[\0\p{Cs}]/gu,'�');

function value(field:SourceField,input:unknown,context:Context):SourceFieldValue|undefined {
  if (input===null) return null;
  if (field.kind==='paragraph') return typeof input==='string'?convertAzureHtml(input,{...context,people:undefined,attachments:undefined}):undefined;
  if (field.kind==='people') {
    const person=identityRef.safeParse(input);
    return person.success?person.data:undefined;
  }
  if (field.kind==='datetime') return typeof input==='string' && Number.isFinite(Date.parse(input))?new Date(input).toISOString():undefined;
  if (field.kind==='number') return typeof input==='number' && Number.isFinite(input)?input:undefined;
  if (typeof input==='string') return safeText(input);
  if (typeof input==='number' || typeof input==='boolean') return String(input);
}

// Work item responses omit empty fields: an absent field is an empty value, as Jira's explicit null.
export function azureFieldValues(raw:Record<string,unknown>,environment:SourceEnvironment,context:Context):SourceIssueEnvironment {
  if (!environment.fields) return {};
  const fields:Record<string,SourceFieldValue>=Object.create(null) as Record<string,SourceFieldValue>;
  for (const field of environment.fields) {
    if (field.readable===false) continue;
    const parsed=Object.hasOwn(raw,field.id)?value(field,raw[field.id],context):null;
    if (parsed!==undefined) fields[field.id]=parsed;
  }
  return {fields};
}
