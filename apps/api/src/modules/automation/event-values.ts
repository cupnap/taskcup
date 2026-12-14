import {idSchema, type Actor, type FormAnswers, type FormField} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {Database} from '../../core';
import type {PublicEventReference} from '../webhooks';
import {readableWorklog} from '../worklog';

type FormAnswerProjection=(client:PoolClient,readers:readonly Actor[],projectId:string,fields:FormField[],answers:FormAnswers)=>Promise<FormAnswers>;
const formAnswerProjections=new WeakMap<Database,FormAnswerProjection>();

export function registerAutomationFormAnswers(db:Database,project:FormAnswerProjection) {
  formAnswerProjections.set(db,project);
  return ()=>{if (formAnswerProjections.get(db)===project) formAnswerProjections.delete(db);};
}

export async function projectFormAnswers<T extends {id:string;version?:number}>(
  db:Database, client:PoolClient, readers:readonly Actor[], projectId:string, issueId:string, form:T,
) {
  const {rows:[response]}=await client.query<{name:string;fields:FormField[];answers:FormAnswers}>(`SELECT f.name,f.fields,coalesce((
      SELECT jsonb_object_agg(field->>'id',f.answers->(field->>'id'))
      FROM jsonb_array_elements(f.fields) item(field)
      LEFT JOIN customfield_definitions d ON d.id=(field#>>'{mapping,customFieldId}')::uuid
      WHERE f.answers ? (field->>'id') AND
        (field#>>'{mapping,customFieldId}' IS NULL OR customfield_visible(d,i.project_id,i.type_id))
    ),'{}'::jsonb) AS answers
    FROM issue_forms f JOIN issues i ON i.id=f.issue_id
    WHERE f.id=$1 AND f.issue_id=$2 AND f.version=$3 AND f.status<>'open'`,[form.id,issueId,form.version??null]);
  const project=formAnswerProjections.get(db);
  return response && project ? [{...form,name:response.name,
    answers:await project(client,readers,projectId,response.fields,response.answers)}] : [form];
}

export async function projectRestrictedWorklog(client:PoolClient, readers:readonly Actor[], projectId:string,
  issueId:string|null, worklog:{id:string;restriction:string;deleted?:boolean},
) {
  const {id,restriction,deleted}=worklog;
  const {rows:[entry]}=await client.query<{seconds:number;startedAt:Date}>(`SELECT w.seconds,w.started_at AS "startedAt"
    FROM unnest($1::uuid[]) AS audience(id) LEFT JOIN worklog_entries w ON w.id=$2 AND w.issue_id=$3
    WHERE ${readableWorklog('$4::text','audience.id','$5::uuid')} AND
      ($6::boolean OR (w.id IS NOT NULL AND ${readableWorklog('w.restriction','audience.id','$5::uuid')}))
    GROUP BY w.seconds,w.started_at HAVING count(*)=cardinality($1::uuid[])`,
  [readers.map(person=>person.id),id,issueId,restriction,projectId,deleted]);
  if (!entry) return null;
  return {id,...(entry.startedAt && {timeSpentSeconds:entry.seconds,started:entry.startedAt.toISOString(),startedAt:entry.startedAt.toISOString()})};
}

export async function approvalValues(client: PoolClient, source: {event?: unknown; published?: PublicEventReference; projectId?: unknown},
issueId: string, initiatorId: string | null,
) {
  const requested = source.event === 'workflow.approval.required';
  if (!requested && source.event !== 'workflow.approval.completed') return;
  const reference = source.published;
  const target = reference?.targets.find(item => item.issueId === issueId);
  if (!target?.approvalId || !reference || !idSchema.safeParse(target.approvalId).success) return;
  const {rows:[round]} = await client.query<{name: string; created: Date; completed: Date | null; added: string[]}>(`
    SELECT r.name,r.requested_at AS created,r.completed_at AS completed,ARRAY(
      SELECT p.user_id FROM workflow_approval_people p WHERE p.round_id=r.id AND p.removed_at IS NULL
      AND $5 AND p.added_xid=$4::xid8 ORDER BY p.user_id
    ) AS added FROM workflow_approval_rounds r WHERE id=$1 AND issue_id=$2 AND project_id=$3`,
  [target.approvalId, issueId, source.projectId, reference.source_xid,requested]);
  if (!round) return;
  return {
    name: round.name,
    createdDate: round.created.toISOString(),
    ...(requested ? {initiator:initiatorId,addedApprovers:round.added} : {
      approver:initiatorId,completedDate:round.completed?.toISOString(),decision:target.approvalState,
    }),
  };
}
