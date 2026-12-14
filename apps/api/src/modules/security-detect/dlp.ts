import {detectionClassificationSchema,detectionSeveritySchema,type DetectionAlert,type DetectionEvidence,type DetectionSeverity} from '@taskcup/shared';
import type {Transaction} from '../../core';
import type {Connection} from './settings';
import {recordAlertChange} from './alerts';

type Classification = DetectionEvidence['classifications'][number];
export type DlpFinding = {
  id:string;at:string;actorId:string|null;projectId:string;issueId:string;commentId:string|null;fieldId:string|null;
  labels:Classification[];ruleIds?:string[];unscanned?:DetectionEvidence['unscanned'];pages?:DetectionEvidence['pages'];
  attachmentId?:string;
  // A repeated scan of an unchecked file: the finding it replaces, and whether its result alone is worth a new alert.
  replaces?:string|null;reportNew?:boolean;
};
type OpenAlert = Pick<DetectionAlert,'id'|'kind'|'severity'|'status'|'version'|'evidence'>;
const secrets = new Set<Classification>(['privateKey','accessToken','embeddedCredential']);
const personal = new Set<Classification>(['paymentCard','nationalId']);
const rank = (severity:DetectionSeverity) => detectionSeveritySchema.options.indexOf(severity);
const canonical = (labels:Iterable<Classification>) => detectionClassificationSchema.options.filter(label=>new Set(labels).has(label));

// Contact details alone, or content that could not be fully read, are worth a look but not a page.
export function findingSeverity(labels:readonly Classification[]):DetectionSeverity {
  if (labels.some(label=>secrets.has(label))) return 'critical';
  if (labels.some(label=>personal.has(label))) return 'medium';
  return 'low';
}

export const dlpCorrelationKey = (finding:Pick<DlpFinding,'actorId'|'issueId'|'fieldId'>) =>
  ['dlp',finding.actorId ?? '-',finding.issueId,finding.fieldId ?? '-'].join(':');

// Rules deleted or switched off while their match waited in a queue no longer report it.
export async function existingRuleIds(client:Connection,ids:readonly string[]) {
  if (!ids.length) return [];
  const {rows} = await client.query<{id:string}>('SELECT id FROM security_detect_rules WHERE id=ANY($1::uuid[]) AND enabled ORDER BY id',
    [[...new Set(ids)]]);
  return rows.map(row=>row.id);
}

// Findings of one author in one issue within the window form one incident with a counter.
// A finding is applied once: replays of the same source are ignored.
export async function recordDlpFinding(tx:Transaction,finding:DlpFinding,windowMinutes:number) {
  const {client} = tx;
  const key = dlpCorrelationKey(finding);
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['taskcup.security-detect:'+key]);
  if ((await client.query('SELECT FROM security_detect_dlp_findings WHERE id=$1',[finding.id])).rowCount) return;
  const requested = [...new Set(finding.ruleIds ?? [])];
  const {rows:rulesMatched} = requested.length ? await client.query<{id:string;severity:DetectionSeverity;action:string}>(
    'SELECT id,severity,action FROM security_detect_rules WHERE id=ANY($1::uuid[]) AND enabled ORDER BY id',[requested]) : {rows:[]};
  const ruleIds = rulesMatched.map(rule=>rule.id);
  const severity = [findingSeverity(finding.labels),...rulesMatched.map(rule=>rule.severity)]
    .reduce((highest,level)=>rank(level)>rank(highest) ? level : highest);
  if (finding.replaces && await reviseFinding(tx,finding,finding.replaces,ruleIds,severity)) return;
  if (finding.reportNew===false || !finding.labels.length && !ruleIds.length && !finding.unscanned) return;
  const {rows:[current]} = await client.query<OpenAlert & {rule_ids:string[];notifies:boolean}>(`
    SELECT id,kind,severity,status,version,evidence,rule_ids,
      EXISTS(SELECT FROM security_detect_rules r WHERE r.id=ANY(a.rule_ids) AND r.action='notify') AS notifies
    FROM security_detect_alerts a
    WHERE kind='dlp' AND correlation_key=$1 AND status IN ('open','investigating')
      AND created_at BETWEEN $2::timestamptz-make_interval(mins=>$3::integer) AND $2::timestamptz+make_interval(mins=>$3::integer)
    ORDER BY created_at DESC,id DESC LIMIT 1 FOR UPDATE`,[key,finding.at,windowMinutes]);
  let alert:OpenAlert|undefined;
  let changed = true;
  if (current) {
    const raised = rank(severity)>rank(current.severity);
    const willNotify = current.status==='open' && !current.notifies &&
      (current.severity==='low' || !current.evidence.classifications.length) && rulesMatched.some(rule=>rule.action==='notify');
    changed = raised || willNotify;
    const rules = [...new Set([...current.rule_ids,...ruleIds])].sort();
    const pages = current.evidence.pages ?? finding.pages;
    const evidence:DetectionEvidence = {
      count:Math.min(current.evidence.count+1,2_147_483_647),
      classifications:canonical([...current.evidence.classifications,...finding.labels]),
      ...(current.evidence.unscanned ?? finding.unscanned ? {unscanned:current.evidence.unscanned ?? finding.unscanned} : {}),
      ...(pages && {pages}),
      ...(rules.length ? {ruleIds:rules.slice(0,50)} : {}),
    };
    ({rows:[alert]} = await client.query<OpenAlert>(`UPDATE security_detect_alerts
      SET evidence=$2,severity=$3,version=version+$4::integer,updated_at=clock_timestamp(),rule_ids=$5
      WHERE id=$1 RETURNING id,kind,severity,status,version,evidence`,
    [current.id,evidence,raised ? severity : current.severity,changed ? 1 : 0,rules]));
  } else {
    const evidence:DetectionEvidence = {count:1,classifications:canonical(finding.labels),...(finding.unscanned && {unscanned:finding.unscanned}),
      ...(finding.pages && {pages:finding.pages}),
      ...(ruleIds.length ? {ruleIds:ruleIds.slice(0,50)} : {})};
    ({rows:[alert]} = await client.query<OpenAlert>(`
      INSERT INTO security_detect_alerts(created_at,kind,severity,actor_id,correlation_key,project_id,issue_id,comment_id,field_id,evidence,rule_ids)
      VALUES($1,'dlp',$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id,kind,severity,status,version,evidence`,
    [finding.at,severity,finding.actorId,key,finding.projectId,finding.issueId,finding.commentId,finding.fieldId,evidence,ruleIds]));
  }
  await insertFinding(client,finding,alert!.id,ruleIds);
  if (changed) await recordAlertChange(tx,alert!,finding.actorId);
}

async function insertFinding(client:Connection,finding:DlpFinding,alertId:string,ruleIds:string[]) {
  await client.query(`INSERT INTO security_detect_dlp_findings(id,alert_id,at,labels,rule_ids,attachment_id,unscanned)
    VALUES($1,$2,$3,$4,$5,$6,$7)`,[finding.id,alertId,finding.at,finding.labels,ruleIds,finding.attachmentId ?? null,finding.unscanned ?? null]);
}

// The alert of a scan that was repeated now says what the new scan found and what it could not check.
// An alert that only reported unchecked files is resolved once the last of them is checked clean.
async function reviseFinding(tx:Transaction,finding:DlpFinding,replaces:string,ruleIds:string[],severity:DetectionSeverity) {
  const {client} = tx;
  // Whatever became of the alert meanwhile, the earlier scans of this file no longer speak for it.
  await client.query(`UPDATE security_detect_dlp_findings SET unscanned=NULL WHERE unscanned IS NOT NULL
    AND attachment_id=$2 AND alert_id=(SELECT alert_id FROM security_detect_dlp_findings WHERE id=$1)`,[replaces,finding.attachmentId]);
  const {rows:[previous]} = await client.query<OpenAlert & {rule_ids:string[]}>(`SELECT a.id,a.kind,a.severity,a.status,a.version,a.evidence,a.rule_ids
    FROM security_detect_dlp_findings f JOIN security_detect_alerts a ON a.id=f.alert_id
    WHERE f.id=$1 AND a.status IN ('open','investigating') FOR UPDATE OF a`,[replaces]);
  if (!previous) return false;
  const rules = [...new Set([...previous.rule_ids,...ruleIds])].sort();
  const classifications = canonical([...previous.evidence.classifications,...finding.labels]);
  const {rows:[other]} = await client.query<{unscanned:NonNullable<DlpFinding['unscanned']>}>(`SELECT unscanned
    FROM security_detect_dlp_findings WHERE alert_id=$1 AND unscanned IS NOT NULL ORDER BY at,id LIMIT 1`,[previous.id]);
  const unscanned = finding.unscanned ?? other?.unscanned;
  const pages = finding.pages ?? (other && previous.evidence.pages);
  const evidence:DetectionEvidence = {count:previous.evidence.count,classifications,
    ...(unscanned && {unscanned}),...(pages && {pages}),
    ...(rules.length ? {ruleIds:rules.slice(0,50)} : {})};
  const settled = !classifications.length && !unscanned && !rules.length;
  const {rows:[alert]} = await client.query<OpenAlert>(`UPDATE security_detect_alerts
    SET evidence=$2,severity=$3,rule_ids=$4,status=CASE WHEN $5 THEN 'resolved' ELSE status END,version=version+1,updated_at=clock_timestamp()
    WHERE id=$1 RETURNING id,kind,severity,status,version,evidence`,
  [previous.id,evidence,rank(severity)>rank(previous.severity) ? severity : previous.severity,rules,settled]);
  await insertFinding(client,finding,alert!.id,ruleIds);
  await recordAlertChange(tx,alert!,settled ? null : finding.actorId);
  return true;
}
