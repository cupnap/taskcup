import { Controller, Inject, Injectable, Param, Put, Req } from '@nestjs/common';
import { checklistItemIdSchema, checklistItemStateSchema, type Actor, type Issue } from '@taskcup/shared';
import { ApiBody, ApiParam, ApiResponse } from '../../core/api-schema';
import { ApiError, parse, Require, UnscopedParams, type ActorRequest } from '../../core';
import { toggleTask } from './documents';
import { issueResponseSchema } from './issue-schema';
import { IssueReader } from './reader';
import { Issues } from './service';

const attempts = 3;

@Injectable()
export class IssueChecklist {
  constructor(
    @Inject(Issues) private readonly issues: Issues,
    @Inject(IssueReader) private readonly reader: IssueReader,
  ) {}

  async toggle(actor: Actor, key: string, localId: string, input: unknown): Promise<Issue> {
    const id = parse(checklistItemIdSchema, localId);
    const {state} = parse(checklistItemStateSchema, input);
    for (let attempt = 1; ; attempt++) {
      const issue = await this.reader.find(actor, {key});
      const document = issue.stored.doc && toggleTask(issue.stored.doc, id, state);
      if (!document) throw new ApiError(404, 'NOT_FOUND', 'Checklist item not found');
      try {
        return await this.issues.update(actor, {id: issue.id}, {description: document, descriptionVersion: issue.descriptionVersion});
      } catch (error) {
        if (!(error instanceof ApiError) || error.getStatus() !== 409 || attempt >= attempts) throw error;
      }
    }
  }
}

@Controller('issues/:issueKey/checklist')
export class IssueChecklistController {
  constructor(@Inject(IssueChecklist) private readonly checklist: IssueChecklist) {}

  @Put(':localId')
  @UnscopedParams('localId')
  @Require('issue.view', 'issueKey')
  @ApiResponse(issueResponseSchema)
  toggle(
    @Req() req: ActorRequest, @Param('issueKey') key: string, @ApiParam('localId', checklistItemIdSchema) localId: string,
    @ApiBody(checklistItemStateSchema) body: unknown,
  ) {
    return this.checklist.toggle(req.actor, key, localId, body);
  }
}
