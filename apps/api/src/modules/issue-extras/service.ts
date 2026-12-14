import {Inject, Injectable} from '@nestjs/common';
import type {Action, Actor, Issue, IssueSummary} from '@taskcup/shared';
import {AccessService, Database, type Transaction} from '../../core';
import {requireLiveMutationToken} from '../../core/token-admission';
import {IssueReader, recordIssueChanges, type IssueChange, type IssueConnection} from '../issues';

@Injectable()
export class IssueExtras {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(IssueReader) private readonly reader: IssueReader,
  ) {}

  read(actor: Actor, key: string | {id:string}, client?: IssueConnection) {
    return this.reader.find(actor, typeof key === 'string' ? {key} : key, client);
  }

  change<T>(
    actor: Actor, key: string | {id:string}, action: Action,
    operation: (tx: Transaction, issue: IssueSummary & Pick<Issue, 'resolution'>) => Promise<T>,
  ) {
    return this.db.transaction(async (tx) => {
      await this.access.lockPermissionChanges(tx.client, 'shared');
      const issue = await this.reader.find(actor, typeof key === 'string' ? {key} : key, tx.client, true);
      await this.access.requireProject(actor, action, issue.projectId, tx.client, issue.id);
      await requireLiveMutationToken(tx.client, actor, issue.projectId);
      return operation(tx, issue);
    });
  }

  async recordFields(tx: Transaction, issue: IssueSummary, actor: Actor, changes: IssueChange[]) {
    if (!changes.length) return;
    await tx.client.query('UPDATE issues SET updated_at=clock_timestamp() WHERE id=$1', [issue.id]);
    await recordIssueChanges(tx, issue, actor.id, changes);
    tx.publish({type: 'issue.updated', payload: {
      projectId: issue.projectId, issueId: issue.id, actorId: actor.id, fields: changes.map(({field}) => field),
    }});
  }
}
