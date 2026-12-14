import {idSchema,visibleFormFields,type FormAnswers,type FormField} from '@taskcup/shared';
import type {StagedUpload} from '../issues';
import {formInputError} from './fields';

export type FormUpload=StagedUpload & {fieldname:string};
export type AttachmentChoice={id:string;name:string};
export type UploadsByField=ReadonlyMap<FormUpload,string>;

function attachmentAnswers(fields:FormField[],answers:FormAnswers) {
  return fields.flatMap(field=>{
    const value=answers[field.id];
    return field.kind==='attachment' && Array.isArray(value)
      ? [{id:field.id,files:[...new Set(value.filter((file):file is string=>typeof file==='string').map(file=>file.toLowerCase()))]}] : [];
  });
}

export function formAttachmentIds(fields:FormField[],answers:FormAnswers) {
  return attachmentAnswers(fields,answers).flatMap(({files})=>files);
}

export function presentFormAttachments(fields:FormField[],answers:FormAnswers,available:ReadonlyMap<string,AttachmentChoice>) {
  const selected=new Map<string,AttachmentChoice>();
  for (const {id,files} of attachmentAnswers(fields,answers)) {
    const matches=files.flatMap(file=>{
      const choice=available.get(file);
      if (!choice) return [];
      selected.set(file,choice);
      return [file];
    });
    if (matches.length || !files.length) answers[id]=matches;
    else delete answers[id];
  }
  return [...selected.values()];
}

export function answersForUploads(fields:FormField[],answers:FormAnswers,uploads:UploadsByField) {
  const result={...answers};
  const visible=new Set(visibleFormFields(fields,answers).filter(field=>field.kind==='attachment').map(field=>field.id));
  for (const [file,id] of uploads) {
    if (!visible.has(file.fieldname)) throw formInputError('A file was sent for an unavailable attachment field');
    const existing=result[file.fieldname];
    result[file.fieldname]=Array.isArray(existing)?[...existing.filter((value):value is string=>typeof value==='string'),id]:[id];
  }
  return result;
}

export function validateUploads(fields:FormField[],answers:FormAnswers,uploads:readonly FormUpload[]) {
  if (formAttachmentIds(fields,answers).length)
    throw formInputError('Upload files with the form submission');
  const visible=new Set(visibleFormFields(fields,answers).filter(field=>field.kind==='attachment').map(field=>field.id));
  if (uploads.some(file=>!idSchema.safeParse(file.fieldname).success || !visible.has(file.fieldname)))
    throw formInputError('A file was sent for an unavailable attachment field');
}
