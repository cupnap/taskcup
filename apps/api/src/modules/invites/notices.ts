import {Inject, Injectable, type OnModuleDestroy, type OnModuleInit} from '@nestjs/common';
import type {DeliveredEvent} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, Database, EventBus} from '../../core';
import {selectablePerson} from '../../core/selectable-people';
import {lockNotificationState, publishNotificationChange} from '../notifications';

type Request = {
  id:string;
  projectId:string|null;
  issueId:string|null;
  userId:string|null;
  requesterId:string|null;
  status:'pending'|'approved'|'declined';
};
type Recipient = {id:string; sysadmin:boolean};

@Injectable()
export class RequestNotices implements OnModuleInit, OnModuleDestroy {
  private unsubscribe?: () => void;
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(EventBus) private readonly bus: EventBus,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  onModuleInit() {
    this.unsubscribe = this.bus.subscribe((event,signal) => this.deliver(event,signal),{
      mode:'durable',name:'invites.request-notices',
      types:['access-requests.submitted','access-requests.resolved','access-requests.site-admitted'],
    });
  }

  onModuleDestroy() {
    this.unsubscribe?.();
  }

  async deliver(event: DeliveredEvent, signal?: AbortSignal) {
    if (event.type !== 'access-requests.submitted' && event.type !== 'access-requests.resolved' &&
      event.type !== 'access-requests.site-admitted') return;
    const pending = event.type === 'access-requests.submitted';
    const requestIds = pending ? event.payload.ids : [event.payload.requestId];
    const admittedUser = event.type === 'access-requests.site-admitted' ? event.payload.userId : null;
    await this.db.transaction(async tx => {
      const {client} = tx;
      signal?.throwIfAborted();
      const claim = await client.query(`INSERT INTO notification_events(id)
        SELECT id FROM outbox_events WHERE id=$1 AND created_at>statement_timestamp()-interval '7 days'
        ON CONFLICT DO NOTHING`,[event.id]);
      if (!claim.rowCount) return;
      await this.access.lockPermissionChanges(client,'shared');
      const {rows} = await client.query<Request>(`SELECT id,project_id AS "projectId",issue_id AS "issueId",
        coalesce($3::uuid,user_id) AS "userId",requester_id AS "requesterId",status
        FROM access_requests WHERE id=ANY($1::uuid[]) AND (status='pending')=$2`,[requestIds,pending,admittedUser]);
      const notices: {requestId:string; userId:string; kind:string}[] = [];
      const reviewerCache = new Map<string, Promise<Recipient[]>>();
      for (const request of rows) {
        const recipients = await this.recipients(request,pending,client,reviewerCache);
        const kind = 'access-requests.' + (request.status === 'pending' ? 'review' : request.status);
        for (const {id} of recipients) notices.push({requestId:request.id,userId:id,kind});
        signal?.throwIfAborted();
      }
      if (!notices.length) return;
      const ids = [...new Set(notices.map(notice=>notice.userId))];
      await lockNotificationState(tx,ids);
      await client.query(`
        WITH delivered AS (
          INSERT INTO notifications(user_id,system_notice,access_request_id,first_event_at,last_event_at)
          SELECT "userId",kind,"requestId",statement_timestamp(),statement_timestamp()
          FROM jsonb_to_recordset($1::jsonb) AS n("requestId" uuid,"userId" uuid,kind text)
          RETURNING user_id
        ), counts AS (SELECT user_id,count(*)::int AS added FROM delivered GROUP BY user_id)
        UPDATE notification_state s SET unread_count=s.unread_count+counts.added FROM counts WHERE s.user_id=counts.user_id`,
        [JSON.stringify(notices)]);
      publishNotificationChange(tx,ids);
    });
  }

  private async reviewers(client: PoolClient, projectId: string|null, issueId: string|null) {
    if (projectId) {
      const actors = await this.access.projectActionRecipients('project.members.manage',projectId,client);
      if (!issueId || !actors.length) return actors;
      const allowed = new Set(await this.access.readersOfIssue({projectId,issueId},actors.map(user=>user.id),client));
      return actors.filter(user=>allowed.has(user.id));
    }
    // Narrow the candidate list using the directory resolver, then check the canonical action.
    const {rows} = await client.query<Recipient>(`SELECT u.id,u.sysadmin FROM users u WHERE ${selectablePerson('u')}
      AND NOT u.service_account AND directory_product_allowed(u)
      AND (u.sysadmin OR 'permission-directory.users.admin'=ANY(directory_actions(u)))`);
    const permitted: Recipient[] = [];
    for (const user of rows)
      if (await this.access.can({...user,sessionId:''},'permission-directory.users.admin',{},client,'read'))
        permitted.push(user);
    return permitted;
  }

  private async recipients(
    request: Request, pending: boolean, client: PoolClient,
    cached: Map<string,Promise<Recipient[]>>,
  ) {
    const {projectId,issueId,requesterId,userId} = request;
    if (pending) {
      const scope = (projectId ?? '')+'/'+(issueId ?? '');
      let reviewers = cached.get(scope);
      if (!reviewers) {
        reviewers = this.reviewers(client,projectId,issueId);
        cached.set(scope,reviewers);
      }
      return (await reviewers).filter(person=>person.id!==requesterId);
    }
    const targets = !projectId ? [userId] : request.status === 'approved' ? [requesterId,userId] : [requesterId];
    const {rows: people} = await client.query<Recipient>(
      `SELECT u.id,u.sysadmin FROM users u WHERE u.id=ANY($1::uuid[]) AND ${selectablePerson('u')}
        AND NOT u.service_account AND directory_product_allowed(u)`,[targets.filter(id=>id!==null)],
    );
    if (!projectId) return people;
    const allowed: Recipient[] = [];
    for (const person of people) {
      // Keep a decline for a hidden issue or project opaque to the requester.
      if (await this.access.can({...person,sessionId:''},issueId?'issue.view':'project.view',
        {projectId,issueId:issueId ?? undefined},client)) allowed.push(person);
    }
    return allowed;
  }
}
