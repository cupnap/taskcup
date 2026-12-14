import {fairQueueCtes,fairQueueDispatch,fairQueueHead} from '../../core/fair-queue';

export const automationQueueOwner=(projectId:string|null)=>projectId??'00000000-0000-0000-0000-000000000000';

export const automationRunsReady="status='queued' AND ready_at<=statement_timestamp()";
const runQueue={
  table:'automation_runs',
  owners:'automation_run_queue_owners',
  ownerColumn:'queue_owner',
  dispatchSequence:'automation_run_dispatch_seq',
  ready:'j.'+automationRunsReady,
  orderBy:'j.ready_at,j.id',
  skipLockedOwner:true,
};
export const automationQueueHead=fairQueueHead(runQueue);
export const automationRunQueue=fairQueueCtes(runQueue);
export const markRunDispatched=fairQueueDispatch(runQueue,
  '(SELECT queue_owner FROM automation_run_queue_owners WHERE queue_owner=$1 FOR UPDATE SKIP LOCKED)');
