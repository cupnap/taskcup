import {Inject, Injectable} from '@nestjs/common';
import {documentToText, pageSchema, type Actor, type CustomFieldDefinition, type CustomFieldTransfer, type DomainEvent, type PluginFieldValueExpression} from '@taskcup/shared';
import {AccessService, ApiError, Database, parse, type Transaction, visibleIssues, wakeWorkOnCommit} from '../../core';
import {queryPage} from '../../core/pagination';
import {IssueTransferWorker} from '../../core/issue-transfer';
import {recordIssueChangesFrom, type IssueConnection} from '../issues';
import {fieldHistory} from './history';
import {customFieldStorage} from './registry';
import {isRichFieldValue, type FieldValue} from './validation';
import {evaluatePluginFieldValue} from './plugin-expressions';

export type FieldMove = {
  field: Pick<CustomFieldDefinition, 'id' | 'name' | 'kind' | 'options'>;
  contextId?: string;
  sourceIds: string[];
  targetId: string | null;
  deleteField?: boolean;
  deleteContext?: boolean;
  clearContextValues?: boolean;
  plainRenderer?: boolean;
  compute?: PluginFieldValueExpression;
};
type PendingTransfer = {fieldId: string; contextId: string | null; sourceIds: string[]; deleteField: boolean; clearContextValues: boolean};
export const transferPending = () => new ApiError(409, 'CUSTOMFIELD_TRANSFER_PENDING', 'A custom field transfer is in progress');
const statusFields = 'id,field_id AS "fieldId",state,error_code AS "errorCode"';
type Status = Omit<CustomFieldTransfer, 'total' | 'processed'>;

export async function requireIdleField(client: IssueConnection, id: string) {
  if ((await client.query(
    "SELECT 1 FROM customfield_transfers WHERE field_id=$1 AND state<>'completed'",
    [id],
  )).rowCount) throw transferPending();
}

export async function pendingFieldTransfers(client: IssueConnection, ids: string[]) {
  if (!ids.length) return new Map<string, PendingTransfer>();
  const {rows} = await client.query<PendingTransfer>(
    `SELECT field_id AS "fieldId",context_id AS "contextId",source_ids AS "sourceIds",
       delete_field AS "deleteField",clear_context_values AS "clearContextValues"
       FROM customfield_transfers WHERE field_id=ANY($1::uuid[]) AND state<>'completed'`, [ids],
  );
  return new Map(rows.map(row => [row.fieldId, row]));
}

export function transferRemovesScope(transfer: PendingTransfer | undefined, contextId?: string | null) {
  return transfer?.deleteField || (transfer?.clearContextValues && transfer.contextId === contextId);
}

export function transferRemovesValue(transfer: PendingTransfer | undefined, value: FieldValue, contextId?: string | null) {
  return value !== null && (transferRemovesScope(transfer, contextId) ||
    [value].flat().some(id => typeof id === 'string' && transfer?.sourceIds.includes(id)));
}

export function transferredValue(move: FieldMove, value: FieldValue): FieldValue {
  if (move.plainRenderer) return isRichFieldValue(value) ? documentToText(value) : value;
  if (value === null || move.deleteField || !move.sourceIds.length) return null;
  const {sourceIds, targetId, field: {kind}} = move;
  const isSource = (item: string) => sourceIds.includes(item);
  if (!Array.isArray(value)) return typeof value === 'string' && isSource(value) ? targetId : value;
  if (kind === 'cascade') {
    const [parent, child] = value;
    if (isSource(parent!)) return targetId ? [targetId] : null;
    if (child && isSource(child)) return targetId ? [parent!, targetId] : [parent!];
    return value;
  }
  const moved = [...new Set(value.flatMap(id => isSource(id) ? targetId ? [targetId] : [] : [id]))];
  return moved.length ? moved : null;
}

function selection(move: FieldMove) {
  const column = customFieldStorage[move.field.kind].column;
  if (move.plainRenderer) return {
    from: 'customfield_values v JOIN issues i ON i.id=v.issue_id',
    where: `v.field_id=$1 AND jsonb_typeof(v.value)='object' AND NOT EXISTS (
      SELECT FROM customfield_configuration_rules r WHERE r.field_id=v.field_id AND r.renderer='rich'
        AND r.configuration_id=customfield_configuration(i.project_id,i.type_id)
    )`,
  };
  if (move.deleteField) return {from: 'customfield_values v', where: 'v.field_id=$1'};
  if (move.sourceIds.length) return {
    from: 'customfield_values v',
    where: 'v.field_id=$1 AND ' + (column === 'list_value' ? 'v.list_value && $2::text[]'
      : 'length(v.text_value)=36 AND v.text_value=ANY($2::text[])'),
    matching: move.sourceIds,
  };
  if (!move.clearContextValues) return {from: 'customfield_values v', where: 'v.field_id=$1 AND FALSE'};
  return {
    from: 'customfield_values v JOIN issues i ON i.id=v.issue_id JOIN customfield_contexts c ON c.id=$2',
    where: 'v.field_id=$1 AND customfield_context_matches(c.project_ids,c.type_ids,i.project_id,i.type_id)',
    matching: move.contextId,
  };
}

export async function queueFieldTransfer(
  tx: Transaction, actorId: string, projectId: string | null, move: FieldMove, event: DomainEvent,
) {
  const {rows: [job]} = await tx.client.query<Status>(
    `INSERT INTO customfield_transfers
       (field_id,project_id,actor_id,context_id,source_ids,delete_field,delete_context,clear_context_values,moves,event)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${statusFields}`,
    [move.field.id, projectId, actorId, move.contextId ?? null, move.sourceIds,
      move.deleteField ?? false, move.deleteContext ?? false, move.clearContextValues ?? false, JSON.stringify([move]), event],
  );
  wakeWorkOnCommit(tx.client, 'customfield_transfers');
  return job!;
}

export async function queueComputedFieldBackfill(tx:Transaction,actorId:string,projectId:string|null,field:CustomFieldDefinition) {
  const compute=field.pluginType?.valueExpression;
  if (!compute) return;
  const {id,name,kind,options}=field;
  await queueFieldTransfer(tx,actorId,projectId,{field:{id,name,kind,options},sourceIds:[],targetId:null,compute},{
    type:'customfields.values.backfilled',payload:{fieldId:id,projectId:projectId??undefined,actorId},
  });
}

async function withVisibleProgress(
  client: IssueConnection, actor: Actor, access: AccessService, job: Status, move: FieldMove,
): Promise<CustomFieldTransfer> {
  const {from, where, matching} = selection(move);
  const params: unknown[] = job.state === 'completed' ? [job.id] : [job.id, move.field.id, ...(matching ? [matching] : [])];
  const visibility = visibleIssues(access, actor);
  const bind = (sql: string, offset: number) => sql.replace(/\$(\d+)/g, (_, n: string) => '$' + (offset + Number(n)));
  const pending = job.state === 'completed' ? '0' : move.compute
    ? '(SELECT count(*)::int FROM '+bind(computedCandidates.from,1)+' WHERE '+bind(computedCandidates.where,1)+
      ' AND v.id IN (SELECT id FROM readable))' :
    '(SELECT count(*)::int FROM ' + bind(from, 1) + ' WHERE ' + bind(where, 1) +
      ' AND v.issue_id IN (SELECT id FROM readable))';
  const {rows: [progress]} = await client.query<{pending:number; processed:number}>(
    `WITH readable AS NOT MATERIALIZED (${bind(visibility.sql, params.length)})
     SELECT ${pending} AS pending,
       (SELECT count(*)::int FROM customfield_transfer_issues WHERE transfer_id=$1
          AND issue_id IN (SELECT id FROM readable)) AS processed`,
    [...params, ...visibility.values],
  );
  return {...job, total:progress!.processed + progress!.pending, processed:progress!.processed};
}

@Injectable()
export class CustomFieldTransfers extends IssueTransferWorker<FieldMove> {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {
    super(db, {
      table: 'customfield_transfers',
      touches: ['customfield_values','customfield_transfer_issues','issues','issue_history'],
      lock: 'customfields.transfers',
      errorCode: 'CUSTOMFIELD_TRANSFER_BATCH_FAILED',
      moveBatch: (tx, job, move, size) => {
        if (move.compute) return backfillComputedField(tx,job.id,job.actor_id,move.field,move.compute,job.cursor,size);
        if (!move.plainRenderer && !move.deleteField && !move.clearContextValues && !move.sourceIds.length) return Promise.resolve([]);
        return moveFieldBatch(tx, job.id, job.actor_id, move, job.cursor, size);
      },
      finish: async ({client}, job) => {
        const move = job.moves[0]!;
        if (move.plainRenderer || move.compute) return;
        const {field: {id: fieldId}, contextId} = move;
        await client.query('SELECT 1 FROM customfield_definitions WHERE id=$1 FOR UPDATE', [fieldId]);
        if (move.deleteField) {
          await client.query('DELETE FROM customfield_definitions WHERE id=$1', [fieldId]);
        } else if (move.deleteContext) {
          await client.query('DELETE FROM customfield_contexts WHERE field_id=$1 AND id=$2', [fieldId, contextId]);
        } else {
          const table = contextId ? 'customfield_contexts' : 'customfield_definitions';
          const values = [contextId ?? fieldId, move.sourceIds];
          await client.query(
            `UPDATE ${table} SET options=(SELECT coalesce(jsonb_agg(option ORDER BY position),'[]'::jsonb)
              FROM jsonb_array_elements(options) WITH ORDINALITY opts(option,position) WHERE NOT option->>'id'=ANY($2::text[]))
             WHERE id=$1`, values,
          );
        }
      },
    });
  }

  list(projectId: string | null, input: unknown) {
    const page = parse(pageSchema, input);
    return queryPage<Status & {createdAt: string}>(this.db, {
      sql: `SELECT ${statusFields},created_at AS "createdAt" FROM customfield_transfers
        WHERE project_id IS NOT DISTINCT FROM $1 AND state<>'completed'`,
      values: [projectId],
    }, page, {keys: [{column:'createdAt', direction:'desc'}], id: {column:'id', direction:'desc'}}).then(({items, nextCursor}) => ({
      items: items.map(({createdAt: _createdAt, ...job}) => ({...job, total:null, processed:null})), nextCursor,
    }));
  }

  async status(actor: Actor, projectId: string | null, transferId: string) {
    const {rows: [row]} = await this.db.pool.query<Status & {moves: FieldMove[]}>(
      `SELECT ${statusFields},moves FROM customfield_transfers WHERE project_id IS NOT DISTINCT FROM $1 AND id=$2`,
      [projectId, transferId],
    );
    if (!row) throw new ApiError(404, 'NOT_FOUND', 'Custom field transfer not found');
    const {moves, ...job} = row;
    return withVisibleProgress(this.db.pool, actor, this.access, job, moves[0]!);
  }

  async retry(actor: Actor, projectId: string | null, transferId: string) {
    const {rowCount} = await this.db.pool.query(
      `UPDATE customfield_transfers SET state='queued',attempts=0,ready_at=clock_timestamp(),error_code=NULL
        WHERE project_id IS NOT DISTINCT FROM $1 AND id=$2 AND state='failed'`,
      [projectId, transferId],
    );
    if (rowCount) this.db.wakeWork('customfield_transfers');
    const job = await this.status(actor, projectId, transferId);
    if (!rowCount) throw new ApiError(409, 'CONFLICT', 'Only failed field transfers can be retried');
    return job;
  }
}

type ComputedField=Pick<CustomFieldDefinition,'id'|'name'|'kind'|'options'>;
type SourceIssue={issue_id:string;title:string;number:number;labels:string[]};

// The issue keyset advances with each batch. The remaining rows used for
// progress are precisely the applicable issues without a materialized value.
const computedCandidates={
  from:'customfield_definitions d JOIN issues v ON v.deleted_at IS NULL',
  where:`d.id=$1 AND (d.owner_project_id IS NULL OR v.project_id=d.owner_project_id)
    AND customfield_visible(d,v.project_id,v.type_id)
    AND NOT EXISTS (SELECT FROM customfield_values c WHERE c.field_id=d.id AND c.issue_id=v.id)`,
};

async function backfillComputedField(tx:Transaction,transferId:string,actorId:string,field:ComputedField,
  expression:PluginFieldValueExpression,cursor:string|null,size:number) {
  const {client}=tx;
  const {rows}=await client.query<SourceIssue>(`
    SELECT v.id AS issue_id,v.title,v.number,v.labels
    FROM ${computedCandidates.from}
    WHERE ${computedCandidates.where} AND ($2::uuid IS NULL OR v.id>$2)
    ORDER BY v.id LIMIT $3 FOR NO KEY UPDATE OF v`,[field.id,cursor,size]);
  if (!rows.length) return [];
  const values=rows.map(({issue_id,...issue})=>({issue_id,value:evaluatePluginFieldValue(expression,issue)}));
  const column=customFieldStorage[field.kind].column;
  const projection=field.kind==='number'?"(changes.value #>> '{}')::double precision":"changes.value #>> '{}'";
  const inserted=await client.query<{issue_id:string}>(`
    INSERT INTO customfield_values(issue_id,field_id,value,${column})
    SELECT changes.issue_id,$1,changes.value,${projection}
    FROM jsonb_to_recordset($2::jsonb) AS changes(issue_id uuid,value jsonb)
    ON CONFLICT(issue_id,field_id) DO NOTHING RETURNING issue_id`,[field.id,JSON.stringify(values)]);
  const selected=new Set(inserted.rows.map(item=>item.issue_id));
  const affected=values.filter(item=>selected.has(item.issue_id));
  if (affected.length) {
    const snapshot={id:field.id,name:field.name,kind:field.kind};
    const changes=await fieldHistory(affected.map(()=>({...snapshot,value:null})),
      affected.map(({value})=>({...snapshot,value})),[field],client);
    await recordIssueChangesFrom(tx,actorId,{
      sql:`SELECT issue_id,field,to_jsonb(before) AS before,to_jsonb(after) AS after
        FROM jsonb_to_recordset($1::jsonb) AS h(issue_id uuid,field text,before text,after text)`,
      values:[JSON.stringify(changes.map((change,index)=>({...change,issue_id:affected[index]!.issue_id})))],
    });
    await client.query(`INSERT INTO customfield_transfer_issues(transfer_id,issue_id)
      SELECT $1,unnest($2::uuid[]) ON CONFLICT DO NOTHING`,[transferId,[...selected]]);
  }
  return {ids:rows.map(item=>item.issue_id),processed:affected.length};
}

async function moveFieldBatch(tx: Transaction, transferId: string, actorId: string, move: FieldMove, cursor: string | null, size: number) {
  const {client} = tx;
  const {field} = move;
  const {from, where, matching} = selection(move);
  const params: unknown[] = [field.id, ...(matching ? [matching] : [])];
  const after = cursor ? ' AND v.issue_id>$' + params.push(cursor) : '';
  const {rows: candidates} = await client.query<{issue_id: string}>(
    `SELECT v.issue_id FROM ${from} WHERE ${where}${after} ORDER BY v.issue_id LIMIT $${params.push(size)}`, params,
  );
  const ids = candidates.map(({issue_id}) => issue_id);
  if (!ids.length) return ids;
  await client.query('SELECT id FROM issues WHERE id=ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE', [ids]);
  const filter: unknown[] = [field.id, ...(matching ? [matching] : []), ids];
  const {rows} = await client.query<{issue_id: string; value: FieldValue}>(
    `SELECT v.issue_id,v.value FROM ${from} WHERE ${where} AND v.issue_id=ANY($${filter.length}::uuid[])`, filter,
  );
  if (!rows.length) return ids;

  const snapshot = {id:field.id, name:field.name, kind:field.kind};
  // The history tells that a field its source had closed was deleted, but not which one and what it held.
  const closed = new Set(move.deleteField ? (await client.query<{id: string}>(
    'SELECT id FROM issues WHERE id=ANY($1::uuid[]) AND customfield_closed($2,project_id)', [ids, field.id],
  )).rows.map(({id}) => id) : []);
  const before = rows.map(({issue_id, value}) => ({...snapshot, ...closed.has(issue_id) ? {name: '', value: null} : {value}}));
  const afterValues = rows.map(({value}) => transferredValue(move, value));
  const afterEntries = afterValues.map((value, i) => ({...before[i]!, value}));
  const changes = await fieldHistory(before, afterEntries, [field], client);
  const history = changes.map((change, i) => ({...change, issue_id:rows[i]!.issue_id}));
  await recordIssueChangesFrom(tx, actorId, {
    sql: `SELECT issue_id,field,to_jsonb(before) AS before,to_jsonb(after) AS after
      FROM jsonb_to_recordset($1::jsonb) AS h(issue_id uuid,field text,before text,after text)`,
    values: [JSON.stringify(history)],
  });

  const updates = rows.flatMap(({issue_id}, i) => afterValues[i] === null ? [] : [{issue_id,value:afterValues[i]}]);
  const removed = rows.flatMap(({issue_id}, i) => afterValues[i] === null ? [issue_id] : []);
  if (removed.length) await client.query(
    'DELETE FROM customfield_values WHERE field_id=$1 AND issue_id=ANY($2::uuid[])', [field.id, removed],
  );
  if (updates.length) {
    const column = customFieldStorage[field.kind].column;
    const value = column === 'list_value' ? 'ARRAY(SELECT jsonb_array_elements_text(changes.value))' : "changes.value #>> '{}'";
    await client.query(
      `UPDATE customfield_values v SET value=changes.value,${column}=${value}
       FROM jsonb_to_recordset($2::jsonb) AS changes(issue_id uuid,value jsonb)
       WHERE v.field_id=$1 AND v.issue_id=changes.issue_id`, [field.id, JSON.stringify(updates)],
    );
  }
  const affected = rows.map(({issue_id}) => issue_id);
  await client.query('UPDATE issues SET updated_at=statement_timestamp() WHERE id=ANY($1::uuid[])', [affected]);
  await client.query(
    'INSERT INTO customfield_transfer_issues(transfer_id,issue_id) SELECT $1,unnest($2::uuid[]) ON CONFLICT DO NOTHING',
    [transferId, affected],
  );
  return ids;
}
