import type {FormStatus} from '@taskcup/shared';
import type {Transaction} from '../../core';

type Submission = {projectId:string;issueId:string;actorId:string;formId:string;templateId:string;status:FormStatus;formVersion:number};

// The issue write lock fixes this snapshot at the submitting transaction,
// even if the durable subscriber sees a later reopening or submission first.
export async function publishFormSubmission(tx:Transaction,payload:Submission) {
  const {rows}=await tx.client.query<{id:string}>(`SELECT template_id AS id FROM issue_forms WHERE issue_id=$1
    GROUP BY template_id HAVING bool_and(status<>'open')`,[payload.issueId]);
  tx.publish({type:'forms.submitted',payload:{...payload,completedTemplateIds:rows.map(row=>row.id)}});
}
