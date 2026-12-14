import {Inject,Injectable} from '@nestjs/common';
import {tokenAllows,type Actor,type DetectionAlert,type DetectionDetail,type DetectionKind} from '@taskcup/shared';
import {AccessService,ApiError,Database,visibleIssues,type Transaction} from '../../core';
import {commentAudienceSql,commentIssueKeys} from '../../core/comment-audience';
import {queryPage} from '../../core/pagination';
import {auditActivityAround} from '../audit';
import type {Connection} from './settings';

type AlertQuery = {limit:number;cursor?:string;kind?:string;status?:string;severity?:string;actorId?:string};
type History = DetectionDetail['timeline'][number];
type Activity = DetectionDetail['activity'][number];
const recommendations:Record<DetectionKind,DetectionDetail['recommendations']> = {
  massExport:['checkExports','reviewSessions'],
  controlsWeakened:['reviewControls','reviewSessions'],
  massDelete:['restoreContent','reviewSessions'],
  suspiciousLogin:['reviewSessions','rotateCredentials'],
  permissionChange:['reviewMembership','reviewSessions'],
  dlp:['removeSensitiveContent','rotateCredentials'],
};
const redacted = (column:string) => `CASE WHEN content_access.value='visible' THEN ${column} END`;
const identityVisible = `(a.comment_id IS NULL OR content_access.value='visible')`;
const alertIdentity = (column:string) => `CASE WHEN ${identityVisible} THEN ${column} END`;
const actorMatches = (id:string) => `a.actor_id=${id} AND ${identityVisible}`;
const alertColumns = `a.id,a.version,a.created_at AS "createdAt",a.updated_at AS "updatedAt",
  a.kind,a.severity,a.status,${alertIdentity('a.actor_id')} AS "actorId",${alertIdentity('a.target_id')} AS "targetId",a.project_id AS "projectId",
  ${redacted('a.issue_id')} AS "issueId",${redacted("p.key||'-'||i.number")} AS "issueKey",${redacted('c.id')} AS "commentId",
  ${redacted('a.field_id')} AS "fieldId",content_access.value AS "contentAccess",
  CASE WHEN content_access.value='visible' THEN a.evidence ELSE a.evidence-'pages' END AS evidence`;
// Security administrators always see that an alert exists. Its issue, comment and field
// stay hidden unless the administrator can currently see that content.
const alertTables = (visible:string) => `FROM security_detect_alerts a
  LEFT JOIN issues i ON i.id=a.issue_id AND i.project_id=a.project_id
  LEFT JOIN projects p ON p.id=i.project_id
  LEFT JOIN issue_comments c ON c.id=a.comment_id AND c.issue_id=i.id
  CROSS JOIN LATERAL (SELECT CASE WHEN a.issue_id IS NULL THEN 'visible' WHEN i.id IS NULL THEN 'removed'
    WHEN ${visible} THEN 'visible' ELSE 'restricted' END AS value) content_access`;
const newest = {keys:[{column:'createdAt',direction:'desc'}],id:{column:'id',direction:'desc'}} as const;
const historyOrder = {keys:[{column:'version',direction:'desc'}],id:{column:'id',direction:'desc'}} as const;
export const missingAlert = () => new ApiError(404,'NOT_FOUND','Resource not found');

export function securityAlertVisibility(access:AccessService,actor:Actor,bind:(value:unknown)=>string,alias='a') {
  if (!tokenAllows(actor,'issue.view')) return alias+'.issue_id IS NULL';
  const scope = visibleIssues(access,actor,true);
  const params = scope.values.map(bind);
  const visible = scope.sql.replace(/\$(\d+)/g,(_,index:string)=>params[Number(index)-1]!);
  const keys=commentIssueKeys(bind(actor.id),alias+'.issue_id');
  return `(${alias}.issue_id IS NULL OR EXISTS (
    SELECT FROM (${visible}) visible WHERE visible.id=${alias}.issue_id AND visible.project_id=${alias}.project_id
      AND (${alias}.comment_id IS NULL OR coalesce((
        SELECT ${commentAudienceSql('comment',keys)} FROM issue_comments comment
        WHERE comment.id=${alias}.comment_id AND comment.issue_id=${alias}.issue_id
      ),NOT EXISTS (
        SELECT FROM comment_activity_audiences removed WHERE removed.comment_id=${alias}.comment_id
          AND removed.issue_id=${alias}.issue_id AND removed.kind='deleted' AND ${commentAudienceSql('removed',keys)} IS NOT TRUE
      )))
      AND (${alias}.field_id IS NULL OR EXISTS (
        SELECT FROM customfield_definitions field WHERE field.id=${alias}.field_id
          AND customfield_visible(field.*,visible.project_id,visible.type_id)
      )) LIMIT 1
  ))`;
}

export async function recordAlertChange(tx:Transaction,alert:Pick<DetectionAlert,'id'|'kind'|'severity'|'status'|'version'>,actorId:string|null) {
  await tx.client.query(`INSERT INTO security_detect_history(alert_id,actor_id,status,version)
    VALUES($1,$2,$3,$4)`,[alert.id,actorId,alert.status,alert.version]);
  tx.publish({type:'security-detect.alert.changed',payload:{id:alert.id,kind:alert.kind,severity:alert.severity,status:alert.status}});
}

@Injectable()
export class SecurityDetect {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService) {}

  private visibility(actor:Actor) {
    const values:unknown[] = [];
    const tables = alertTables(securityAlertVisibility(this.access,actor,value=>'$'+values.push(value)));
    return {tables,values};
  }

  list(actor:Actor,page:AlertQuery) {
    const {tables,values} = this.visibility(actor);
    const where = ['true'];
    for (const [column,value] of [['a.kind',page.kind],['a.status',page.status],['a.severity',page.severity]]) {
      if (value!==undefined) where.push(column+'=$'+values.push(value));
    }
    if (page.actorId!==undefined) where.push(actorMatches('$'+values.push(page.actorId)));
    return queryPage<DetectionAlert>(this.db,{
      sql:`SELECT ${alertColumns} ${tables} WHERE ${where.join(' AND ')}`,
      values,
      cursorContext:JSON.stringify(['security-detect.alerts',actor.id,page.kind,page.status,page.severity,page.actorId]),
    },page,newest);
  }

  async visibleAlert(actor:Actor,id:string,client:Connection=this.db.pool,lock=false) {
    const {tables,values} = this.visibility(actor);
    const {rows:[alert]} = await client.query<DetectionAlert>(
      `SELECT ${alertColumns} ${tables} WHERE a.id=$${values.length+1}${lock?' FOR UPDATE OF a':''}`,[...values,id],
    );
    return alert;
  }

  async detail(actor:Actor,id:string) {
    const alert = await this.visibleAlert(actor,id);
    if (!alert) throw missingAlert();
    const history = await this.historyPage(actor,id,{limit:100});
    const {rows:activity} = await this.db.pool.query<Activity>(`SELECT at,$2::text AS kind,weight AS count
      FROM security_detect_alert_activity WHERE alert_id=$1 ORDER BY at,signal_id LIMIT 100`,[id,alert.kind]);
    const audit = await this.auditPage(actor,alert,{limit:50});
    const relatedAlerts = await this.relatedAlerts(actor,alert);
    return {alert,timeline:history.items,timelineNextCursor:history.nextCursor,activity,
      auditActivity:audit.items,auditNextCursor:audit.nextCursor,relatedAlerts,recommendations:recommendations[alert.kind]};
  }

  async audit(actor:Actor,id:string,page:{limit:number;cursor?:string}) {
    const alert = await this.visibleAlert(actor,id);
    if (!alert) throw missingAlert();
    return this.auditPage(actor,alert,page);
  }

  // The journal belongs to audit viewers. Detection access alone does not reveal it.
  private async auditPage(actor:Actor,alert:DetectionAlert,page:{limit:number;cursor?:string}) {
    if (!alert.actorId || !await this.access.can(actor,'audit.view',{},this.db.pool,'read')) return {items:[],nextCursor:null};
    return auditActivityAround(this.db,{actorId:alert.actorId,at:alert.createdAt,
      projectId:alert.contentAccess==='visible' ? alert.projectId : null,issueId:alert.issueId},page,actor.id+':'+alert.id);
  }

  private async relatedAlerts(actor:Actor,alert:DetectionAlert) {
    if (!alert.actorId) return [];
    const {tables,values} = this.visibility(actor);
    const id = '$'+values.push(alert.actorId);
    const at = '$'+values.push(alert.createdAt);
    const current = '$'+values.push(alert.id);
    const {rows} = await this.db.pool.query<DetectionDetail['relatedAlerts'][number]>(`
      SELECT a.id,a.created_at AS "createdAt",a.kind,a.severity,a.status ${tables}
      WHERE ${actorMatches(id)} AND a.id<>${current}
        AND a.created_at BETWEEN ${at}::timestamptz-interval '1 hour' AND ${at}::timestamptz+interval '1 hour'
      ORDER BY a.created_at DESC,a.id DESC LIMIT 25`,values);
    return rows;
  }

  private historyPage(actor:Actor,id:string,page:{limit:number;cursor?:string}) {
    return queryPage<History>(this.db,{
      sql:'SELECT id,at,actor_id AS "actorId",status,version FROM security_detect_history WHERE alert_id=$1',
      values:[id],
      cursorContext:'security-detect.timeline:'+actor.id+':'+id,
    },page,historyOrder);
  }

  async timeline(actor:Actor,id:string,page:{limit:number;cursor?:string}) {
    if (!await this.visibleAlert(actor,id)) throw missingAlert();
    return this.historyPage(actor,id,page);
  }

  update(actor:Actor,id:string,input:Pick<DetectionAlert,'status'|'version'>) {
    return this.db.transaction(async tx=>{
      const alert = await this.visibleAlert(actor,id,tx.client,true);
      if (!alert) throw missingAlert();
      if (alert.version!==input.version) throw new ApiError(409,'CONFLICT','Security alert has changed');
      if (alert.status===input.status) return alert;
      const {rows:[edit]} = await tx.client.query<Pick<DetectionAlert,'updatedAt'|'version'|'status'>>(
        `UPDATE security_detect_alerts SET version=version+1,status=$2,updated_at=clock_timestamp()
         WHERE id=$1 RETURNING version,status,updated_at AS "updatedAt"`,[id,input.status],
      );
      const result = {...alert,...edit!};
      await recordAlertChange(tx,result,actor.id);
      return result;
    });
  }
}
