import { documentReferences, type RichDocument } from '@taskcup/shared';
import type { Transaction } from '../../core';

export async function syncChecklist(tx: Transaction, issueId: string, doc: RichDocument | null, creating = false) {
  const tasks = doc ? documentReferences(doc).tasks : [];
  // A new issue starts with no checklist rows and NULL summary columns.
  if (creating && !tasks.length) return;
  if (!creating) await tx.client.query('DELETE FROM issue_checklist_items WHERE issue_id=$1', [issueId]);
  if (tasks.length) await tx.client.query(
    `INSERT INTO issue_checklist_items(issue_id,local_id,position,done,text,assignee_ids,due_date)
     SELECT $1,t."localId",t.position,t.state='DONE',t.text,t."assigneeIds",t."dueDate"::date
     FROM jsonb_to_recordset($2::jsonb) AS t("localId" text,position int,state text,text text,"assigneeIds" uuid[],"dueDate" text)`,
    [issueId, JSON.stringify(tasks.map((task, position) => ({...task, position})))],
  );
  await tx.client.query('SELECT refresh_issue_checklist_summary(ARRAY[$1::uuid])', [issueId]);
}
