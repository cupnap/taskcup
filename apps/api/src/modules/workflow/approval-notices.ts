import {Inject, Injectable, type OnModuleDestroy, type OnModuleInit} from '@nestjs/common';
import {ModuleRef} from '@nestjs/core';
import {localizationText, type Actor, type DeliveredEvent} from '@taskcup/shared';
import {Database, EventBus} from '../../core';
import {acknowledgeApprovalRequest, deferApprovalRequests, resumeApprovalRequest,
  type ApprovalRequestAnchor} from '../../core/deferred-approval-request';
import {bulkIssueApprovalRequests, bulkTaskEvents} from '../../core/issue-event-projection';
import {siteBaseUrl} from '../../core/site-settings';
import {IssueReader, type IssueConnection} from '../issues';

const template = 'workflow.approval.required';

@Injectable()
export class ApprovalNotices implements OnModuleInit, OnModuleDestroy {
  private cleanup: (() => void)[] = [];
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(EventBus) private readonly bus: EventBus,
    @Inject(IssueReader) private readonly reader: IssueReader,
    @Inject(ModuleRef) private readonly modules: ModuleRef,
  ) {}
  async onModuleInit() {
    // Mail's issue summaries use Boards, which imports workflow policy. Resolve
    // its provider after Nest has constructed the module graph.
    const {MailNotices, enqueueMailNoticeBatch, escapeMailHtml} = await import('../mail');
    const mail = this.modules.get(MailNotices, {strict: false});
    this.cleanup = [
      mail.register(template, (actor, id, client) => this.render(actor, id, client, escapeMailHtml)),
      this.bus.subscribe(async (event, signal) => {
        const approvalId = event.type === 'workflow.approval.reconciled' ? event.payload.readyRoundId : undefined;
        const anchors = await this.requests(event);
        if (!anchors.length) return;
        await this.db.transaction(async ({client}) => {
          const deferred = approvalId ? new Set<string>() : await deferApprovalRequests(client,'mail',anchors);
          const requests = anchors.filter(({event: request}) => !deferred.has(request.id)).map(anchor => ({
            id:anchor.event.payload.approvalId, writerXid:anchor.writerXid,
          }));
          if (!requests.length) return;
          const {rows} = await client.query<{round_id: string; users: string[]}>(`
            SELECT a.round_id,array_agg(DISTINCT a.user_id ORDER BY a.user_id) AS users
            FROM workflow_approval_people a JOIN workflow_approval_rounds r ON r.id=a.round_id
            JOIN jsonb_to_recordset($1::jsonb) request(id uuid,"writerXid" text) ON request.id=a.round_id
            JOIN issues i ON i.id=r.issue_id AND i.project_id=r.project_id AND i.status_id=r.status_id
            WHERE a.removed_at IS NULL AND a.decision IS NULL AND r.state='pending'
              AND i.deleted_at IS NULL AND i.archived_at IS NULL
              AND a.added_xid=coalesce(request."writerXid"::xid8,(SELECT writer_xid FROM outbox_events WHERE id=$2))
            GROUP BY a.round_id ORDER BY a.round_id`, [JSON.stringify(requests),anchors[0]!.sourceId]);
          await enqueueMailNoticeBatch(client,template,rows.map(row => ({reference:row.round_id,userIds:row.users})));
          signal?.throwIfAborted();
          if (approvalId) await acknowledgeApprovalRequest(client,'mail',approvalId);
        });
      }, {name: 'workflow.approval.notices', mode: 'durable'}),
    ];
  }
  onModuleDestroy() {
    for (const stop of this.cleanup) stop();
  }
  private async requests(event: DeliveredEvent): Promise<ApprovalRequestAnchor[]> {
    if (event.type === 'workflow.approval.reconciled' && event.payload.readyRoundId) {
      const request = await resumeApprovalRequest(this.db.pool,'mail',event.payload.readyRoundId);
      return request ? [request] : [];
    }
    if (event.type === 'bulk.completed' && event.payload.notify) {
      return (await bulkTaskEvents(this.db.pool,event,[template])).flatMap(({event: request, writerXid}) =>
        request.type === template ? [{event:request,sourceId:event.id,writerXid}] : []);
    }
    const direct = event.type === template ? [event] : event.type === 'issue-ops.bulk.created' ? bulkIssueApprovalRequests(event) : [];
    return direct.map(request => ({event:request,sourceId:event.id}));
  }
  private async render(actor: Actor, id: string, client: IssueConnection, escape: (value: string) => string) {
    const {rows: [row]} = await client.query<{issueId: string; projectId: string; key: string}>(`
      SELECT r.issue_id AS "issueId",r.project_id AS "projectId",p.key || '-' || i.number AS key
      FROM workflow_approval_people a JOIN workflow_approval_rounds r ON r.id=a.round_id
      JOIN issues i ON i.id=r.issue_id AND i.project_id=r.project_id AND i.status_id=r.status_id
      JOIN projects p ON p.id=r.project_id AND NOT p.archived
      JOIN workflow_schemes w ON w.project_id=r.project_id
      WHERE a.round_id=$1 AND a.user_id=$2 AND a.removed_at IS NULL AND a.decision IS NULL AND r.state='pending'
        AND (cardinality(r.source_group_ids)=0 OR EXISTS (
          SELECT FROM permission_effective_groups(a.user_id) g WHERE g.group_id=ANY(r.source_group_ids)))
        AND r.configuration_version>=coalesce((w.approval_revisions ->> (i.type_id::text || '/' || i.status_id::text))::int,0)`,
    [id, actor.id]);
    if (!row || !await this.reader.canRead(actor, row.issueId, row.projectId, false, client)) return;
    const url = await siteBaseUrl(client) + '/browse/' + encodeURIComponent(row.key);
    const language = actor.language ?? 'en';
    const subject = localizationText(language, 'approval.required')!;
    const action = localizationText(language, 'approval.openIssue')!;
    return {subject, text: subject + '\n' + url,
      html: `<p>${escape(subject)}</p><p><a href="${escape(url)}">${escape(action)}</a></p>`};
  }
}
