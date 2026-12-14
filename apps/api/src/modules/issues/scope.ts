import { taskcupPipeline } from '@taskcup/shared';
import { Catch, UseFilters, type ArgumentsHost } from '@nestjs/common';
import { z } from 'zod';
import { ApiError, ApiFilter } from '../../core';
import { missingIssue } from './reader';

@Catch(ApiError)
class IssueScopeFilter extends ApiFilter {
  catch(error: ApiError, host: ArgumentsHost) {
    const response = error.getResponse() as {error: {message: string}};
    const message = response.error.message;
    // The shared guard distinguishes a failed scope lookup from a private project.
    const params = host.switchToHttp().getRequest().params;
    if (error.getStatus() === 404 && (params?.issueKey || params?.inactiveIssueKey || params?.issueIdOrKey) &&
      (message === 'Resource not found' || message === 'Project not found'))
      return super.catch(missingIssue(), host);
    return super.catch(error, host);
  }
}

export const deleteIssueQuery = z.object({
  notify:taskcupPipeline(z.enum(['true','false']).optional().transform(value => value !== 'false')),
}).strict();

export const emptyIssueQuery = z.object({}).strict();

export const IssueScopeErrors = () => UseFilters(IssueScopeFilter);
