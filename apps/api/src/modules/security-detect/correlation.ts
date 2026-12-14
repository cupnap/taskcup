import {Inject,Injectable,type OnModuleDestroy,type OnModuleInit} from '@nestjs/common';
import type {DeliveredEvent} from '@taskcup/shared';
import {Database,EventBus,type Transaction} from '../../core';
import {correlateActivity,type Signal,type Source} from './activity';
import {activeRules,classifyText,timedOut} from './classify';
import {dlpCorrelationKey,recordDlpFinding,type DlpFinding} from './dlp';
import {stableId} from './ids';
import {SecurityDetectSettings,writtenWhileDlpOn} from './settings';
import {correlateSignIn} from './sign-in';

type ContentMutation = {
  projectId:string;issueIds:string[];targetKind:'issue'|'comment'|'field';targetIds:string[]|null;actorId:string|null;
};
type RuleFinding = {id:string;issueId:string;projectId:string;contentId:string;ruleIds:string[]};
type Content = {id:string;issueId:string;projectId:string;contentId:string;targetKind:ContentMutation['targetKind'];classifications:DlpFinding['labels']};
const relevant = new Set<DeliveredEvent['type']>(['security-detect.sign-in','security-detect.activity','issue.deleted','issue.created',
  'issue.updated','issue.commented','issue.comment.edited','issue-ops.bulk.created','customfields.values.changed']);

@Injectable()
export class SecurityDetectionWorker implements OnModuleInit,OnModuleDestroy {
  private unsubscribe?:()=>void;

  constructor(@Inject(Database) private readonly db:Database,@Inject(EventBus) private readonly events:EventBus,
    @Inject(SecurityDetectSettings) private readonly settings:SecurityDetectSettings) {}

  onModuleInit() {
    this.unsubscribe=this.events.subscribe((event,signal)=>this.consume(event,signal),{
      mode:'durable',name:'security-detect.correlate',types:[...relevant],
    });
  }

  onModuleDestroy() { this.unsubscribe?.(); }

  async consume(event:DeliveredEvent,signal?:AbortSignal) {
    if (!relevant.has(event.type)) return;
    const mutation = contentMutation(event);
    if (!mutation && (event.type==='issue.updated' || event.type==='issue.deleted' && !event.payload.actorId)) return;
    const ruled = mutation ? await this.ruleFindings(event.id,mutation) : [];
    if (mutation && !ruled.length && !await this.hasContent(event.id,mutation)) return;
    await this.db.transaction(async tx=>{
      signal?.throwIfAborted();
      const policy = await this.settings.activePolicy(tx.client);
      if (!policy || mutation && !policy.dlpEnabled) return;
      // New thresholds count activity from their change; content keeps its check across them.
      const {rows:[source]} = await tx.client.query<Source>(`SELECT id,created_at::text AS at FROM outbox_events
        WHERE id=$1 AND ${mutation ? writtenWhileDlpOn('created_at','$2::timestamptz','$3::timestamptz') : 'created_at>=$2::timestamptz'}
          AND created_at>=statement_timestamp()-interval '14 days'`,
      mutation ? [event.id,policy.dlpOffFrom,policy.dlpOnFrom] : [event.id,policy.changedAt]);
      if (!source) return;
      if (mutation) await correlateContent(tx,source,mutation,policy.windowMinutes,ruled);
      else if (event.type==='security-detect.sign-in') await correlateSignIn(this.db,tx,source,event.payload,policy);
      else {
        const activity = this.activity(source,event);
        if (activity) await correlateActivity(tx,source,activity,policy);
      }
      signal?.throwIfAborted();
    });
  }

  // Administrator rules read the committed text here, outside any write transaction, under the shared
  // regex deadline. The issue may have moved to another project or into the trash since the event.
  private async ruleFindings(eventId:string,mutation:ContentMutation) {
    const rules = await activeRules(this.db.pool);
    if (!rules.length) return [];
    const {rows} = await this.db.pool.query<{issueId:string;projectId:string;contentId:string;text:string}>(
      mutation.targetKind==='issue' ? `SELECT id AS "issueId",project_id AS "projectId",id AS "contentId",
          concat_ws(E'\n',title,description,environment,epic_name) AS text FROM issues WHERE id=ANY($1::uuid[])`
        : mutation.targetKind==='comment' ? `SELECT c.issue_id AS "issueId",i.project_id AS "projectId",c.id AS "contentId",c.body AS text
          FROM issue_comments c JOIN issues i ON i.id=c.issue_id WHERE c.issue_id=ANY($1::uuid[]) AND c.id=ANY($2::uuid[])`
          : `SELECT v.issue_id AS "issueId",i.project_id AS "projectId",v.field_id AS "contentId",v.text_value AS text FROM customfield_values v
            JOIN customfield_definitions d ON d.id=v.field_id AND d.kind IN ('text','textarea','url') JOIN issues i ON i.id=v.issue_id
            WHERE v.issue_id=ANY($1::uuid[]) AND v.field_id=ANY($2::uuid[]) AND v.text_value IS NOT NULL`,
      mutation.targetKind==='issue' ? [mutation.issueIds] : [mutation.issueIds,mutation.targetIds ?? []]);
    const findings:RuleFinding[] = [];
    for (const row of rows) {
      const found = await classifyText(this.db,row.text,{builtin:false,rules,budgetMs:1000});
      if (found!==timedOut && found.ruleIds.length) findings.push({id:stableId(eventId,'rules',row.contentId),issueId:row.issueId,
        projectId:row.projectId,contentId:row.contentId,ruleIds:found.ruleIds});
    }
    return findings;
  }

  private async hasContent(eventId:string,mutation:ContentMutation) {
    const found = await this.db.pool.query(`SELECT 1 FROM outbox_events o JOIN security_detect_content c ON c.writer=o.writer_xid
      WHERE o.id=$1 AND c.issue_id=ANY($2::uuid[]) AND c.target_kind=$3
        AND ($4::uuid[] IS NULL OR c.content_id=ANY($4)) LIMIT 1`,
    [eventId,mutation.issueIds,mutation.targetKind,mutation.targetIds]);
    return found.rowCount===1;
  }

  private activity(source:Source,event:DeliveredEvent):Signal|undefined {
    if (event.type==='security-detect.activity') {
      const {id,kind,count,factors} = event.payload;
      if (kind==='controlsWeakened')
        return {id:source.id,kind,actorId:id,subject:'controls:'+id,weight:count,immediate:true,severity:'high',factors};
      return {id:source.id,kind,actorId:id,subject:id,weight:count,severity:kind==='permissionChange' ? 'medium' : 'high'};
    }
    if (event.type==='issue.deleted' && event.payload.actorId) {
      const id = event.payload.actorId;
      return {id:source.id,kind:'massDelete',actorId:id,subject:id,weight:1,severity:'high'};
    }
  }
}

function contentMutation(event:DeliveredEvent):ContentMutation|undefined {
  if (event.type==='issue-ops.bulk.created') return {...event.payload,targetKind:'issue',targetIds:null};
  if (event.type==='issue.updated' && !event.payload.fields.some(field=>['title','description','environment','epicName'].includes(field))) return;
  switch (event.type) {
    case 'issue.created': case 'issue.updated':
      return {projectId:event.payload.projectId,issueIds:[event.payload.issueId],actorId:event.payload.actorId ?? null,
        targetKind:'issue',targetIds:null};
    case 'issue.commented': case 'issue.comment.edited':
      return {projectId:event.payload.projectId,issueIds:[event.payload.issueId],actorId:event.payload.actorId ?? null,
        targetKind:'comment',targetIds:[event.payload.commentId]};
    case 'customfields.values.changed':
      return {projectId:event.payload.projectId,issueIds:[event.payload.issueId],actorId:event.payload.actorId ?? null,
        targetKind:'field',targetIds:event.payload.fieldIds};
  }
}

async function correlateContent(tx:Transaction,source:Source,mutation:ContentMutation,windowMinutes:number,ruled:readonly RuleFinding[]) {
  const {rows} = await tx.client.query<Content>(`
    WITH found AS (
      DELETE FROM security_detect_content c USING outbox_events o
      WHERE o.id=$1 AND c.writer=o.writer_xid AND c.issue_id=ANY($2::uuid[])
        AND c.target_kind=$3 AND ($4::uuid[] IS NULL OR c.content_id=ANY($4))
      RETURNING c.id,c.issue_id,c.content_id,c.target_kind,c.classifications
    ) SELECT f.id,f.issue_id AS "issueId",coalesce(i.project_id,$5) AS "projectId",f.content_id AS "contentId",
        f.target_kind AS "targetKind",f.classifications
      FROM found f LEFT JOIN issues i ON i.id=f.issue_id`,
  [source.id,mutation.issueIds,mutation.targetKind,mutation.targetIds,mutation.projectId]);
  // Findings follow the issue into the project it is in now.
  const findings = rows.map((row):DlpFinding=>({
    id:row.id,at:source.at,actorId:mutation.actorId,projectId:row.projectId,issueId:row.issueId,
    commentId:row.targetKind==='comment' ? row.contentId : null,fieldId:row.targetKind==='field' ? row.contentId : null,
    labels:row.classifications,
  }));
  for (const rule of ruled) findings.push({id:rule.id,at:source.at,actorId:mutation.actorId,projectId:rule.projectId,
    issueId:rule.issueId,commentId:mutation.targetKind==='comment' ? rule.contentId : null,
    fieldId:mutation.targetKind==='field' ? rule.contentId : null,labels:[],ruleIds:rule.ruleIds});
  // Lock incidents in one order so concurrent bulk writes cannot deadlock.
  findings.sort((a,b)=>dlpCorrelationKey(a).localeCompare(dlpCorrelationKey(b)) || a.id.localeCompare(b.id));
  for (const finding of findings) await recordDlpFinding(tx,finding,windowMinutes);
}
