import {visibleFormFields,type FormAnswers,type FormField} from '@taskcup/shared';
import {RequestError} from '../../client';

export type FormFiles=Record<string,File[]>;

export function formFilePayload(fields:readonly Pick<FormField,'id'|'kind'|'condition'>[],answers:FormAnswers,files:FormFiles,
  submission:()=>unknown) {
  const selected=visibleFormFields(fields,answers).flatMap(field=>
    field.kind==='attachment'?(files[field.id]??[]).map(file=>({field:field.id,file})):[]);
  if (!selected.length) return;
  if (selected.length>10) throw new RequestError('FORM_FILE_LIMIT',400);
  const payload=new FormData();
  payload.append('submission',JSON.stringify(submission()));
  for (const {field,file} of selected) payload.append(field,file);
  return payload;
}
