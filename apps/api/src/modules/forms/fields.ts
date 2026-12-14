import {z} from 'zod';
import {taskcupNumber,offsetDateTimeCheck,urlCheck,createIssueSchema,emailSchema,formBuiltinKinds,formCustomFieldKinds,idSchema,visibleFormFields,type CustomFieldKind,type FormAnswers,type FormField} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {ApiError,parse,resourceNotFound} from '../../core';
import {regexFailure,withRegexStatementDeadline} from '../../core/safe-regex';

const urlSchema = z.string().check(urlCheck).refine(value=>/^https?:\/\//i.test(value));
const dateSchema = z.string().date().refine(value=>!value.startsWith('0000'));
const datetimeSchema = z.string().check(offsetDateTimeCheck).refine(value=>!value.startsWith('0000'));
const compatibleKinds = {
  text:z.string().max(255),textarea:z.string().max(20000),number:taskcupNumber().finite(),boolean:z.boolean(),
  date:dateSchema,datetime:datetimeSchema,time:z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9](?::[0-5][0-9](?:\.[0-9]{1,3})?)?$/),
  email:emailSchema,url:urlSchema,
  labels:z.array(z.string().trim().min(1).max(64)).max(30),
  attachment:z.array(idSchema).max(10),
};
const extendedMappings=new Set(['components','fixVersions','affectedVersions','storyPoints','environment','startDate']);
const nullableMappings=new Set(['dueDate','assigneeId','storyPoints','environment','startDate','parentId']);
const listMappings=new Set(['labels','components','fixVersions','affectedVersions']);

export const formInputError = (message:string) => new ApiError(400,'INVALID_INPUT',message);
export const formMissing = resourceNotFound;
export const formConflict = () => new ApiError(409,'FORM_CONFLICT','The form changed. Reload it before trying again');

export function compatibleFormField(field:FormField,kind?:CustomFieldKind) {
  if (!field.mapping) return true;
  return typeof field.mapping==='string'
    ? formBuiltinKinds[field.mapping]?.includes(field.kind)
    : kind!==undefined && formCustomFieldKinds[kind]?.includes(field.kind);
}

function optionsValid(field:FormField,value:unknown) {
  const options=new Set(field.options.map(option=>option.value));
  if (['select','radio','user','group','parent','sprint'].includes(field.kind))
    return typeof value==='string' && options.has(value);
  return Array.isArray(value) && new Set(value).size===value.length && value.every(item=>typeof item==='string' && options.has(item));
}

export function cascadeSelection(field:FormField,value:unknown):string[] {
  if (!Array.isArray(value) || typeof value[0]!=='string') return [];
  const root=field.options.find(option=>option.value===value[0] && !option.parent);
  if (!root) return [];
  const child=field.options.find(option=>option.value===value[1] && option.parent===root.value);
  return child ? [root.value,child.value] : [root.value];
}

function validAnswer(field:FormField,value:NonNullable<FormAnswers[string]>) {
  if (field.kind==='section') return false;
  if (field.kind==='cascade') return Array.isArray(value) && value.length>0 && cascadeSelection(field,value).length===value.length;
  if (field.kind==='table')
    return Array.isArray(value) && value.every(row=>Array.isArray(row) && row.length===field.columns?.length);
  if (Object.hasOwn(compatibleKinds,field.kind))
    return compatibleKinds[field.kind as keyof typeof compatibleKinds].safeParse(value).success;
  return optionsValid(field,value);
}

async function matchPatterns(client:PoolClient,checks:{value:string;pattern:string}[]) {
  if (!checks.length) return true;
  try {
    return await withRegexStatementDeadline(client,async matches=>{
      const {rows:[row]}=await client.query<{matches:boolean}>(`SELECT bool_and(${matches('value','pattern')}) AS matches
        FROM jsonb_to_recordset($1::jsonb) AS checks(value text,pattern text)`,[JSON.stringify(checks)]);
      return row!.matches;
    },250);
  } catch (error) {
    if (regexFailure(error)) throw formInputError('Invalid form field expression');
    throw error;
  }
}

export async function validateFormPatterns(client:PoolClient,fields:FormField[]) {
  await matchPatterns(client,fields.flatMap(field=>field.validation?.pattern?[{value:'',pattern:field.validation.pattern}]:[]));
}

export async function validateFormAnswers(client:PoolClient,fields:FormField[],input:FormAnswers,complete:boolean) {
  const byId=new Map(fields.map(field=>[field.id,field]));
  if (Object.keys(input).some(id=>!byId.has(id))) throw formInputError('The form contains an unknown answer');
  const visible=visibleFormFields(fields,input);
  const answers:FormAnswers={};
  const checks:{value:string;pattern:string}[]=[];
  for (const field of visible) {
    const value=input[field.id];
    if (complete && field.required && (value==null || (typeof value==='string' && !value.trim()) ||
      (Array.isArray(value) && value.length===0) ||
      (field.kind==='table' && Array.isArray(value) && value.every(row=>Array.isArray(row) && row.every(cell=>!cell.trim())))))
      throw formInputError('Complete all required fields');
    if (value===undefined) continue;
    answers[field.id]=value;
    if (value===null) continue;
    if (!validAnswer(field,value)) throw formInputError('An answer has the wrong type or an unavailable choice');
    const {min,max,minLength,maxLength,pattern}=field.validation??{};
    if (typeof value==='number' && ((min!==undefined && value<min) || (max!==undefined && value>max)))
      throw formInputError('Enter a number within the configured range');
    if (typeof value==='string') {
      const length=Array.from(value).length;
      if ((minLength!==undefined && length<minLength) || (maxLength!==undefined && length>maxLength))
        throw formInputError('Enter text within the configured length');
      if (pattern) checks.push({value,pattern});
    }
  }
  if (!await matchPatterns(client,checks)) throw formInputError('An answer does not match the configured format');
  return answers;
}

export function mappedFormValues(fields:FormField[],answers:FormAnswers,clear:boolean) {
  const values:Record<string,unknown>={};
  const custom:FormAnswers={};
  const extensions:Record<string,unknown>={};
  for (const field of fields) {
    let value=answers[field.id];
    if (!field.mapping || value===undefined || (value===null && !clear)) continue;
    if (typeof field.mapping!=='string') custom[field.mapping.customFieldId]=value;
    else {
      if (field.mapping==='sprint') continue;
      const key=field.mapping==='affectedServices'?'components':field.mapping;
      if (value===null && listMappings.has(key)) value=[];
      if (value===null && key==='description') value='';
      if (value===null && !nullableMappings.has(key)) throw formInputError('A linked issue field cannot be cleared');
      (extendedMappings.has(key)?extensions:values)[key]=value;
    }
  }
  if (Object.keys(custom).length) extensions.customFields=custom;
  if (Object.keys(extensions).length) values.extensions=extensions;
  return values;
}

export function mappedSprintValue(fields:readonly FormField[],answers:FormAnswers) {
  const field=fields.find(field=>field.mapping==='sprint');
  const answer=field && answers[field.id];
  return typeof answer==='string' || answer===null ? answer : undefined;
}

export function formIssueInput(fields:FormField[],answers:FormAnswers,typeId:string) {
  return parse(createIssueSchema,{...mappedFormValues(fields,answers,false),typeId});
}

export function uuidChoices(field:FormField) {
  return field.options.every(option=>idSchema.safeParse(option.value).success && option.value===option.value.toLowerCase());
}
