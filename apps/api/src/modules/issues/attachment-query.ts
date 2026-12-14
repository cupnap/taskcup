import {attachmentCountSql, selectedAttachmentCount} from './attachment-count';
import {backfillReady, backfillTailSql, registerBackfill} from '../../core';
import {registerIssueExtension} from './extensions';
import { registerQueryField } from '../query';
import {lockIssueBackfillBatch} from './derived-backfill';

const name = 'issues.attachment_count';
const expression = () => backfillReady(name) ? 'i.attachment_count' : 'coalesce(i.attachment_count,legacy_attachments.total,0)';
const join = (issues: string) => backfillReady(name) ? undefined : `LEFT JOIN (
  SELECT issue_id,count(*)::int AS total FROM issue_attachments
  WHERE ${backfillTailSql(name, 'issue_id')}
    AND issue_id IN (SELECT id FROM (${issues}) candidate WHERE attachment_count IS NULL)
  GROUP BY issue_id
) legacy_attachments ON legacy_attachments.issue_id=i.id AND i.attachment_count IS NULL`;
registerBackfill({
  name,
  touches: ['issues'],
  async fill(client, after, size) {
    const batch = await lockIssueBackfillBatch(client, after, size, 'attachment_count IS NULL');
    // A separate snapshot under the issue lock includes committed writes; changes waiting for the lock apply their deltas afterward.
    if (batch.count) await client.query(
      `UPDATE issues i SET attachment_count=(SELECT count(*)::int FROM issue_attachments a WHERE a.issue_id=i.id)
       WHERE i.id=ANY($1::uuid[])`, [batch.ids]);
    return batch;
  },
});

registerQueryField('attachments', {
  kind: 'number',
  get expression() { return expression(); },
  scopedJoin: ({issues}) => join(issues),
  fallbackPageColumns: ['attachment_count'],
  get heapOrder() { return !backfillReady(name); },
  nonNullSort: true,
  countPageMatches: true,
  column: {expression: attachmentCountSql},
  operators: ['IS EMPTY', 'IS NOT EMPTY'],
  predicate: ({operator, invalid}) => {
    if (operator === 'IS EMPTY') return expression() + '=0';
    if (operator === 'IS NOT EMPTY') return expression() + '>0';
    return invalid('fieldOperator');
  },
});

// Expose the same current count to rules and the detail representation used by their actor.
registerIssueExtension({
  key:'attachments',
  async present(issues,_actor,client) {
    const counts = new Map<string, number>();
    const ids = issues.flatMap(issue => {
      if (!('descriptionDocument' in issue)) return [];
      const count = selectedAttachmentCount in issue ? issue[selectedAttachmentCount] : undefined;
      if (typeof count !== 'number') return [issue.id];
      counts.set(issue.id, count);
      return [];
    });
    if (!ids.length) return counts;
    const {rows}=await client.query<{id:string;count:number}>(
      `SELECT i.id,${attachmentCountSql} AS count FROM issues i WHERE i.id=ANY($1::uuid[])`, [ids]);
    for (const {id,count} of rows) counts.set(id,count);
    return counts;
  },
});
