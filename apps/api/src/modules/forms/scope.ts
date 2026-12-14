import {Catch,UseFilters,type ArgumentsHost} from '@nestjs/common';
import {ApiError,ApiFilter} from '../../core';
import {formMissing} from './fields';

@Catch(ApiError)
class FormScopeFilter extends ApiFilter {
  catch(error:ApiError,host:ArgumentsHost) {
    return super.catch(error.getStatus()===404?formMissing():error,host);
  }
}

export const FormScopeErrors=()=>UseFilters(FormScopeFilter);
