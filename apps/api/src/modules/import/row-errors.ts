import {importSystemFields,type ImportField} from '@taskcup/shared';
import {ZodError} from 'zod';
import {ApiError} from '../../core/errors';

const prefix = 'IMPORT_FIELD/';

export async function inImportField<T>(field:ImportField,work:()=>Promise<T>) {
  try { return await work(); }
  catch (error) {
    if (error instanceof ZodError) throw new ApiError(400,prefix+field+'/INVALID_INPUT','Invalid import field');
    if (!(error instanceof ApiError) || error.getStatus() >= 500 || error.getStatus() === 401) throw error;
    const {error:{code,message}} = error.getResponse() as {error:{code:string;message:string}};
    if (code.startsWith(prefix)) throw error;
    throw new ApiError(error.getStatus(),prefix+field+'/'+code,message);
  }
}

export function importFieldError(input:string) {
  if (!input.startsWith(prefix)) return {code:input};
  const [,field,code] = input.split('/');
  return {code:code ?? input,field:importSystemFields.find(value => value === field)};
}
