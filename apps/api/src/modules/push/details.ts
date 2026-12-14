import {Inject,Injectable} from '@nestjs/common';
import {createHash} from 'node:crypto';
import type {Actor,DeliveredEvent,PushDeliveryDetails} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService,ApiError,Database} from '../../core';
import {canReadBoardEvent} from '../boards';
import {notificationDeliveries,notificationTargets} from '../notifications';
import {preferredPushKind,pushAccountJoins,pushAccountLive,siteOwnActionsMuted,type RecipientDevice} from './eligibility';

export type PushReceipt = {device_id:string;source_id:string;event_id:string;issue_id:string|null};
type Target = NonNullable<Awaited<ReturnType<typeof notificationTargets>>>;
type Subject = Pick<PushDeliveryDetails,'title'|'key'|'href'>;

export function pushTopic(receipt:PushReceipt,target:Target) {
  const subject = target.issueId ?? target.sprintId ?? target.versionId ?? receipt.event_id;
  // Provider replacement is scoped to one device and one issue, sprint, or release.
  return createHash('sha256').update(receipt.device_id).update(subject).digest().subarray(0,24).toString('base64url');
}

export async function targetsForReceipt(client:PoolClient,access:AccessService,receipt:PushReceipt) {
  const {rows:[source]} = await client.query<DeliveredEvent & {created_at:Date}>(
    'SELECT id,type,payload,created_at FROM outbox_events WHERE id=$1',[receipt.source_id],
  );
  if (!source) return;
  const projected = source.type==='issue-ops.bulk.created' ? {
    ...source,payload:{...source.payload,issueIds:receipt.issue_id ? [receipt.issue_id] : []},
  } : source;
  const event = notificationDeliveries(projected).find(item => item.id===receipt.event_id);
  const target = event && await notificationTargets(client,access,event);
  if (target) return {target,createdAt:source.created_at};
}

@Injectable()
export class PushDetails {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService) {}

  async read(actor:Actor,id:string):Promise<PushDeliveryDetails> {
    const result = await this.db.transaction(async ({client}) => {
      await this.access.lockPermissionChanges(client,'shared');
      const {rows:[receipt]} = await client.query<RecipientDevice & PushReceipt>(`
        SELECT d.id,d.user_id AS "ownerId",d.kinds,n.preferences,${siteOwnActionsMuted} AS "siteMuted",
          job.device_id,job.source_id,job.event_id,job.issue_id
        FROM push_deliveries job JOIN push_devices d ON d.id=job.device_id AND d.user_id=job.owner_id
        ${pushAccountJoins}
        WHERE job.id=$1 AND job.owner_id=$2 AND d.session_id=$3 AND ${pushAccountLive}
          AND job.attempts>0 AND job.state IN ('waiting','sent') AND job.expires_at>statement_timestamp()`,
      [id,actor.id,actor.sessionId]);
      if (!receipt) return;
      const hit = await targetsForReceipt(client,this.access,receipt);
      if (!hit?.target.visible.includes(actor.id)) return;
      const {target} = hit;
      const kind = preferredPushKind(target,receipt);
      if (!kind) return;
      const subject = await this.subject(client,actor,target);
      if (!subject) return;
      const {rows:[author]} = await client.query<{name:string}>('SELECT name FROM users WHERE id=$1',[target.actorId]);
      return {...subject,actor:author?.name ?? null,kind,topic:pushTopic(receipt,target)};
    });
    if (!result) throw new ApiError(404,'NOT_FOUND','Resource not found');
    return result;
  }

  private async subject(client:PoolClient,actor:Actor,target:Target):Promise<Subject|undefined> {
    const {projectId,issueId,sprintId,versionId} = target;
    if (issueId) {
      if (!await this.access.can(actor,'issue.view',{projectId,issueId},client,'read')) return;
      const {rows:[issue]} = await client.query<{key:string;title:string}>(`
        SELECT p.key||'-'||i.number AS key,i.title FROM issues i JOIN projects p ON p.id=i.project_id
        WHERE i.id=$1 AND i.project_id=$2 AND i.deleted_at IS NULL`,[issueId,projectId]);
      if (issue) return {...issue,href:'/browse/'+encodeURIComponent(issue.key)};
      return;
    }
    if (sprintId) {
      const {rows:[sprint]} = await client.query<{title:string;boardId:string;status:string}>(`
        SELECT name AS title,board_id AS "boardId",status FROM board_sprints
        WHERE id=$1 AND project_id=$2 AND deleted_at IS NULL`,[sprintId,projectId]);
      if (!sprint || !await canReadBoardEvent(this.access,actor,{projectId,boardId:sprint.boardId},client)) return;
      if (sprint.status==='completed' && await this.access.can(actor,'report.view',{projectId},client,'read')) {
        const search = new URLSearchParams({kind:'sprint',board:sprint.boardId,sprint:sprintId});
        return {title:sprint.title,key:null,href:'/projects/'+projectId+'/reports?'+search};
      }
      const search = new URLSearchParams(sprint.status==='active' ? {sprint:sprintId} : {view:'backlog'});
      return {title:sprint.title,key:null,href:'/boards/'+sprint.boardId+'?'+search};
    }
    if (!await this.access.can(actor,'project.view',{projectId},client,'read')) return;
    const {rows:[release]} = await client.query<{title:string}>(`
      SELECT name AS title FROM release_versions WHERE id=$1 AND project_id=$2 AND NOT archived`,[versionId,projectId]);
    if (release) return {title:release.title,key:null,href:'/projects/'+projectId+'/releases/'+versionId};
  }
}
