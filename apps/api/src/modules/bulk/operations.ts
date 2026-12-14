import {Inject, Injectable} from '@nestjs/common';
import type {Actor, BulkOperation, IssuePatch} from '@taskcup/shared';
import {ApiError, type Transaction} from '../../core';
import {requireLiveMutationToken} from '../../core/token-admission';
import {IssueItemTransferWorker,type IssueTransferItemResult} from '../../core/issue-transfer-items';
import {IssueLifecycle, IssueMoves} from '../issue-ops';
import {IssueActivity, IssueReader, Issues} from '../issues';
import type {BulkTarget} from './selection';
import {BulkTasks,type TaskRow} from './tasks';
import {applyBulkEdit} from './collections';

@Injectable()
export class BulkOperationWorker extends IssueItemTransferWorker<TaskRow> {
  constructor(
    @Inject(BulkTasks) private readonly tasks: BulkTasks,
    @Inject(IssueReader) private readonly reader: IssueReader,
    @Inject(Issues) private readonly issues: Issues,
    @Inject(IssueActivity) private readonly activity: IssueActivity,
    @Inject(IssueLifecycle) private readonly lifecycle: IssueLifecycle,
    @Inject(IssueMoves) private readonly moves: IssueMoves,
  ) {
    super(tasks.queue);
  }

  protected runItem(tx: Transaction, task: TaskRow) {
    return this.tasks.apply(tx,task,(itemTx,actor,target,operation,notify) =>
      this.apply(itemTx,actor,target,operation,notify));
  }

  protected recordItem(tx: Transaction, task: TaskRow, result: IssueTransferItemResult) {
    return this.tasks.recordItem(tx,task,result);
  }

  private apply(tx: Transaction, actor: Actor, target: BulkTarget, operation: BulkOperation, notify: boolean) {
    switch (operation.kind) {
      case 'edit':
        return applyBulkEdit(tx,actor,target,operation,this.issues,this.activity);
      case 'transition': {
        const {statusId,fields} = operation.overrides?.[target.id] ?? operation;
        return this.patch(tx,actor,target,{...fields,statusId:statusId.toLowerCase()});
      }
      case 'move':
        return this.move(tx,actor,target,operation.overrides?.[target.id] ?? operation.destination,notify);
      case 'watch':
      case 'unwatch':
        return this.activity.setWatching(actor,target,operation.kind === 'watch');
      case 'delete':
        return this.issues.remove(actor,target,{eventCaptured:true});
      case 'archive':
        return this.lifecycle.archive(actor,target,{includeDescendants:true});
    }
  }

  private async patch(tx: Transaction, actor: Actor, target: BulkTarget, fields: IssuePatch) {
    if (fields.description === undefined) return this.issues.update(actor,target,fields,{omitDetails:true});
    const current = await this.reader.find(actor,target,tx.client);
    if (current.projectId !== target.projectId) throw new ApiError(404,'NOT_FOUND','Issue not found');
    return this.issues.update(actor,target,{...fields,descriptionVersion:current.descriptionVersion},{omitDetails:true});
  }

  private async move(
    tx: Transaction, actor: Actor, target: BulkTarget,
    destination: Extract<BulkOperation,{kind:'move'}>['destination'], notify: boolean,
  ) {
    const {projectId,subtasks,...fields} = destination;
    if (projectId !== target.projectId) {
      await requireLiveMutationToken(tx.client,actor,projectId);
      await this.tasks.requireNotifications(tx,actor,projectId,notify);
      return this.moves.move(actor,target,target.projectId,destination);
    }
    if (subtasks && Object.keys(subtasks).length)
      throw new ApiError(400,'INVALID_INPUT','Subtask mapping applies to moves between projects');
    return this.issues.update(actor,target,fields,{asMove:true,omitDetails:true});
  }
}
