import {Inject, Injectable} from '@nestjs/common';
import {documentToText, readLegacyMarkdown, type Actor, type EditorField, type RichDocument} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, Database, type Transaction} from '../../core';
import {commentAudienceCte,commentAudienceSql} from '../../core/comment-audience';
import {IssueTransferWorker} from '../../core/issue-transfer';

export type RendererMove = {projectId: string; field: EditorField};
type Row = {id: string; issue_id: string; text: string; doc: RichDocument | null};

const descriptionFilter = "NOT i.description_plain AND (i.description<>'' OR i.description_doc->'content'<>'[]'::jsonb)";
const commentFilter = 'NOT c.body_plain';
const source = {
  description: {
    select: 'i.id,i.id AS issue_id,i.description AS text,i.description_doc AS doc',
    from: 'issues i', row: 'i', where: descriptionFilter,
  },
  comment: {
    select: 'c.id,c.issue_id,c.body AS text,c.body_doc AS doc',
    from: 'issue_comments c JOIN issues i ON i.id=c.issue_id', row: 'c', where: commentFilter,
  },
};

export async function hasRendererValues(tx: Transaction, projectId: string, field: EditorField) {
  const {from, where} = source[field];
  return !!(await tx.client.query('SELECT FROM ' + from + ' WHERE i.project_id=$1 AND ' + where + ' LIMIT 1', [projectId])).rowCount;
}

export async function hasPendingRendererConversion(client:PoolClient,access:AccessService,actor:Actor,projectId:string,fields:EditorField[]) {
  const visible=access.visibleIssues(actor);
  const project='$'+(visible.values.length+1), person='$'+(visible.values.length+2), changed='$'+(visible.values.length+3);
  const {rowCount}=await client.query(`WITH ${commentAudienceCte(person,`SELECT ${project}::uuid AS project_id`)}
    SELECT FROM editor_transfers j CROSS JOIN LATERAL jsonb_array_elements(j.moves) m
    WHERE j.project_id=${project} AND j.state<>'completed' AND m->>'field'=ANY(${changed}::text[]) AND (
      m->>'field'='description' OR EXISTS (
        SELECT FROM (${visible.sql}) i JOIN issue_comments c ON c.issue_id=i.id
        WHERE i.project_id=j.project_id AND NOT c.body_plain
          AND greatest(c.created_at,c.edited_at)<=j.created_at
          AND ${commentAudienceSql('c','(SELECT keys FROM comment_audience)')}
      )
    ) LIMIT 1`,[...visible.values,projectId,actor.id,fields]);
  return !!rowCount;
}

async function convertBatch(tx: Transaction, actor: string, move: RendererMove, jobId:string, cursor: string | null, size: number) {
  const {client} = tx;
  const {row, select, from, where} = source[move.field];
  const description = move.field === 'description';
  // Returning the project renderer to rich does not extend an existing conversion to new edits.
  const boundary=description?'':' AND greatest(c.created_at,c.edited_at)<=(SELECT created_at FROM editor_transfers WHERE id=$3)';
  const job=description?[]:[jobId];
  const {rows: candidates} = await client.query<{id: string; issue_id: string}>(
    `SELECT ${row}.id,i.id AS issue_id FROM ${from} WHERE i.project_id=$1 AND ${where}${boundary}
       ${cursor ? 'AND ' + row + '.id>$'+(3+job.length) : ''} ORDER BY ${row}.id LIMIT $2`,
    [move.projectId,size,...job,...(cursor?[cursor]:[])],
  );
  if (!candidates.length) return [];
  const ids = candidates.map(item => item.id);
  // Issue edits take the parent first. Follow their lock order and recheck
  // the target after waiting, including a concurrent edit or deletion.
  await client.query('SELECT id FROM issues WHERE id=ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE',
    [description ? ids : [...new Set(candidates.map(item => item.issue_id))]]);
  const {rows} = await client.query<Row>(
    `SELECT ${select} FROM ${from} WHERE ${row}.id=ANY($1::uuid[]) AND i.project_id=$2
       AND ${where}${boundary} ORDER BY ${row}.id FOR NO KEY UPDATE OF ${row}`, [ids,move.projectId,...job],
  );
  if (!rows.length) return ids;
  const changes = rows.map(item => {
    const before = item.doc ?? readLegacyMarkdown(item.text);
    // Plain text outlives directory and attachment permissions. Keep references
    // anonymous even if the original author could resolve their names.
    const projected = documentToText(before, {media: () => ({name: 'attachment'})});
    const after = !description && !projected.trim() ? '…' : projected;
    return {id: item.id, issue_id: item.issue_id, field: description ? 'description' : 'commentBody.' + item.id, before, after};
  });
  const values = [JSON.stringify(changes)];
  if (description) {
    await client.query(
      `UPDATE issues i SET description=x.after,description_plain=true,description_doc=NULL,
         description_version=description_version+1,updated_at=clock_timestamp()
         FROM jsonb_to_recordset($1::jsonb) x(id uuid,after text) WHERE i.id=x.id`, values,
    );
    const {rows: removed} = await client.query<{issue_id: string}>(
      'DELETE FROM issue_checklist_items WHERE issue_id=ANY($1::uuid[]) RETURNING issue_id', [rows.map(item => item.id)],
    );
    if (removed.length) await client.query('SELECT refresh_issue_checklist_summary($1::uuid[])',
      [[...new Set(removed.map(item => item.issue_id))]]);
  } else {
    await client.query(
      `UPDATE issue_comments c SET body=x.after,body_plain=true,body_doc=NULL,
         body_version=body_version+1,edited_at=clock_timestamp()
         FROM jsonb_to_recordset($1::jsonb) x(id uuid,after text) WHERE c.id=x.id`, values,
    );
  }
  const {recordIssueChangesFrom} = await import('../issues');
  await recordIssueChangesFrom(tx, actor, {
    sql: 'SELECT issue_id,field,before,after FROM jsonb_to_recordset($1::jsonb) AS x(issue_id uuid,field text,before jsonb,after jsonb)',
    values,
  });
  return ids;
}

@Injectable()
export class EditorTransfers extends IssueTransferWorker<RendererMove> {
  constructor(@Inject(Database) db: Database) {
    super(db, {
      table: 'editor_transfers',
      touches: ['issues','issue_comments','issue_checklist_items','issue_history','query_issue_substrings'],
      lock: 'editor.transfers',
      errorCode: 'EDITOR_CONVERSION_FAILED',
      // The setting takes effect immediately, including for writes during the job.
      publishOnCompletion: false,
      moveBatch: (tx, job, move, size) => convertBatch(tx, job.actor_id, move, job.id, job.cursor, size),
    });
  }
}
