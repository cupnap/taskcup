import {canonicalJson, customFieldValuesSchema, lostDocumentNodes, plainTextDocument, type Actor, type CustomFieldDefinition, type IssueSummary} from '@taskcup/shared';
import {AccessService, ApiError, type Transaction} from '../../core';
import {recordIssueChanges, recordIssueChangesFrom, registerIssueExtension, type IssueChange, type IssueConnection} from '../issues';
import {applicableFields, customFieldStorage, definitionColumns, fieldValueColumn} from './registry';
import {pendingFieldTransfers, transferPending, transferRemovesScope, transferRemovesValue} from './transfer';
import {fieldHistory, formatSnapshot, type SnapshotEntry} from './history';
import {noteKnownValues, noteUnknownValues, type ValueKey} from './rule-fields';
import {isRichFieldValue, validatedValue, type FieldValue} from './validation';
import {evaluatePluginFieldValue} from './plugin-expressions';

type ValueRow = {issueId: string; fieldId: string; value: FieldValue};
type StoredChange = {issueId:string; field:CustomFieldDefinition; previous:FieldValue; value:FieldValue};
type ProjectFieldBatch = {
  fields:CustomFieldDefinition[]; existing:ReadonlyMap<string,FieldValue>;
  transfers:Awaited<ReturnType<typeof pendingFieldTransfers>>; changes:StoredChange[];
  validated:Map<string,FieldValue>;
};

export function restoreCustomFieldValuesFrom(tx:Transaction,source:string,values:readonly unknown[]) {
  return tx.client.query(`
    INSERT INTO customfield_values(issue_id,field_id,value,text_value,number_value,date_value,time_value,user_value,list_value)
    ${source}`,[...values]);
}

async function present(
  issues: readonly Pick<IssueSummary, 'id' | 'projectId' | 'typeId'>[], actor: Actor, client: IssueConnection, access: AccessService,
) {
  const projects = access.visibleProjectReferences(actor);
  const issueParameter = projects.values.length + 1;
  const {rows} = await client.query<ValueRow>(
    `WITH selected AS MATERIALIZED (
       SELECT id,project_id,type_id
       FROM unnest($${issueParameter}::uuid[],$${issueParameter + 1}::uuid[],$${issueParameter + 2}::uuid[])
            AS selected_issues(id,project_id,type_id)
     ), fields AS MATERIALIZED (
       SELECT types.project_id,types.type_id,d.id,d.kind
       FROM (SELECT DISTINCT project_id,type_id FROM selected) types CROSS JOIN customfield_definitions d
       WHERE customfield_visible(d,types.project_id,types.type_id)
     )
     SELECT v.issue_id AS "issueId",v.field_id AS "fieldId",v.value FROM selected i
     JOIN customfield_values v ON v.issue_id=i.id
     JOIN fields d ON d.id=v.field_id AND d.project_id=i.project_id AND d.type_id=i.type_id
     WHERE d.kind<>'project' OR v.text_value IN (SELECT allowed.id::text FROM (${projects.sql}) allowed)`,
    [...projects.values, issues.map(issue => issue.id), issues.map(issue => issue.projectId), issues.map(issue => issue.typeId)],
  );
  const byIssue = new Map<string, Record<string, FieldValue>>();
  for (const row of rows) {
    const values = byIssue.get(row.issueId) ?? {};
    values[row.fieldId] = row.value;
    byIssue.set(row.issueId, values);
  }
  return byIssue;
}

registerIssueExtension({
  key: 'customFields',
  history: {labelKey: 'customfields.fields', format: formatSnapshot},
  present,
  create: {
    schema: customFieldValuesSchema.default({}),
    screenFields: Object.keys,
    async canSkipBatchSave({client},{projectId,typeId},values) {
      return values.every(value => !Object.keys(value).length) &&
        (await applicableFields(client,projectId,typeId,true,true)).every(field=>
          !field.required && field.defaultValue==null && !field.pluginType?.valueExpression);
    },
    async save(tx, issue, values, actor, access) {
      const changes = await saveValues(tx, issue, values, actor, access, true);
      await recordIssueChanges(tx, issue, actor.id, changes);
    },
  },
  update: {
    schema: customFieldValuesSchema,
    projectConfiguration: true,
    onTypeChange: () => ({}),
    onProjectMove: moveProjectCustomFields,
    onCoreChange: fields => fields.has('title') || fields.has('labels') ? {} : undefined,
    screenFields: Object.keys,
    save: (tx, issue, values, actor, context, access) => saveValues(tx, issue, values, actor, access, false, context),
  },
});

function groupBy<T,K>(rows: readonly T[], key: (row: T) => K) {
  const groups = new Map<K,T[]>();
  for (const row of rows) {
    const value = key(row);
    const group = groups.get(value);
    if (group) group.push(row);
    else groups.set(value,[row]);
  }
  return groups;
}

async function moveProjectCustomFields(tx: Transaction, issues: readonly IssueSummary[], actor: Actor, access: AccessService) {
  const {client} = tx;
  const projectId = issues[0]!.projectId;
  const fieldsByType = new Map<string,CustomFieldDefinition[]>();
  const byType = groupBy(issues,issue=>issue.typeId);
  for (const typeId of byType.keys()) fieldsByType.set(typeId,await applicableFields(client,projectId,typeId,true,true));
  const fieldIds = [...new Set([...fieldsByType.values()].flatMap(fields=>fields.map(field=>field.id)))];
  const history = new Map<string,IssueChange[]>();
  if (!fieldIds.length) return history;
  const transfers = await pendingFieldTransfers(client,fieldIds);
  const {rows} = await client.query<ValueRow>(
    `SELECT issue_id AS "issueId",field_id AS "fieldId",value FROM customfield_values
     WHERE issue_id=ANY($1::uuid[]) AND field_id=ANY($2::uuid[])`,[issues.map(issue=>issue.id),fieldIds]);
  const existing = groupBy(rows,row=>row.issueId);
  for (const [typeId,items] of byType) {
    const fields = fieldsByType.get(typeId)!;
    if (!fields.length) continue;
    const changes:StoredChange[] = [];
    const validated = new Map<string,FieldValue>();
    for (const issue of items) await saveValues(tx,issue,{},actor,access,false,
      {projectChanged:true,typeChanged:true,transition:false},
      {fields,existing:new Map(existing.get(issue.id)?.map(row=>[row.fieldId,row.value])),transfers,changes,validated});
    if (!changes.length) continue;
    await storeProjectFieldChanges(client,changes);
    const snapshots = (key:'previous'|'value') => changes.map(({field,...change})=>
      ({id:field.id,name:field.name,kind:field.kind,value:change[key]}));
    const entries = await fieldHistory(snapshots('previous'),snapshots('value'),fields,client);
    for (const [index,{issueId}] of changes.entries()) {
      const issueHistory = history.get(issueId) ?? [];
      issueHistory.push(entries[index]!);
      history.set(issueId,issueHistory);
    }
  }
  return history;
}

// Removes stored values that are still the ones a transfer brought, and answers how many there were. Nobody knows them from then on.
export async function removeTransferredFieldValues(client: IssueConnection, values: {issueId: string; fieldId: string; value: FieldValue}[]) {
  const {rows} = await client.query<ValueKey>(`DELETE FROM customfield_values v USING jsonb_to_recordset($1::jsonb) x("issueId" uuid,"fieldId" uuid,value jsonb)
    WHERE v.issue_id=x."issueId" AND v.field_id=x."fieldId" AND v.value=x.value RETURNING v.issue_id AS "issueId",v.field_id AS "fieldId"`,[JSON.stringify(values)]);
  await noteUnknownValues(client,rows);
  return rows.length;
}

export async function storeProjectFieldChanges(client: IssueConnection, changes: StoredChange[]) {
  const removed = changes.filter(change=>change.value===null).map(({issueId,field})=>({issueId,fieldId:field.id}));
  if (removed.length) await client.query(`DELETE FROM customfield_values v USING
    jsonb_to_recordset($1::jsonb) x("issueId" uuid,"fieldId" uuid)
    WHERE v.issue_id=x."issueId" AND v.field_id=x."fieldId"`,[JSON.stringify(removed)]);
  const stored = changes.flatMap(({issueId,field,value})=>value===null ? [] : [{
    issueId,fieldId:field.id,value,projection:fieldValueColumn(value,field.kind),
    column:customFieldStorage[field.kind].column,
  }]);
  const sqlTypes = {text_value:'text',number_value:'double precision',date_value:'date',time_value:'timestamptz',
    user_value:'uuid',list_value:'text[]'} as const;
  for (const [column,values] of groupBy(stored,row=>row.column)) {
    await client.query(`INSERT INTO customfield_values(issue_id,field_id,value,${column})
      SELECT x."issueId",x."fieldId",x.value,x.projection
      FROM jsonb_to_recordset($1::jsonb) x("issueId" uuid,"fieldId" uuid,value jsonb,projection ${sqlTypes[column]})
      ON CONFLICT(issue_id,field_id) DO UPDATE SET value=excluded.value,${column}=excluded.${column}`,
      [JSON.stringify(values)]);
  }
}

async function saveValues(
  tx: Transaction,
  issue: IssueSummary,
  values: Record<string, unknown>,
  actor: Actor,
  access: AccessService,
  creating: boolean,
  context: {typeChanged: boolean; transition: boolean; lostNodes?: string[]; projectChanged?: boolean} = {typeChanged: false, transition: false},
  batch?: ProjectFieldBatch,
) {
  const configured = batch?.fields ?? await applicableFields(tx.client, issue.projectId, issue.typeId, true, true);
  const refreshOnly = !creating && !context.typeChanged && !Object.keys(values).length;
  const fields = refreshOnly ? configured.filter(field => field.pluginType?.valueExpression) : configured;
  const old = batch ? Object.fromEntries(batch.existing) : Object.fromEntries(creating || !fields.length ? [] : (await tx.client.query<ValueRow>(
    'SELECT field_id AS "fieldId",value FROM customfield_values WHERE issue_id=$1 AND field_id=ANY($2::uuid[])',
    [issue.id, fields.map(({id}) => id)],
  )).rows.map(({fieldId, value}) => [fieldId, value]));
  const applicable = new Set(fields.map((f) => f.id));
  const outside = Object.keys(values).filter((id) => !applicable.has(id));
  if (outside.length) {
    const stored = await tx.client.query<CustomFieldDefinition & {storedValue: FieldValue}>(
      `SELECT d.*,v.value AS "storedValue" FROM customfield_values v
       JOIN (SELECT ${definitionColumns} FROM customfield_definitions) d ON d.id=v.field_id
       WHERE v.issue_id=$1 AND v.field_id=ANY($2::uuid[]) AND d.kind<>'hidden-switch'
         AND NOT customfield_closed(d.id::text,$3)
         AND NOT EXISTS (SELECT FROM customfield_configuration_rules r WHERE r.field_id=d.id AND r.hidden
           AND r.configuration_id=customfield_configuration($3,$4))
       ORDER BY d.id FOR SHARE OF d`,
      [issue.id, outside, issue.projectId, issue.typeId],
    );
    for (const id of outside) {
      const field = stored.rows.find((row) => row.id === id);
      if (!field || values[id] !== null)
        throw new ApiError(400, 'CUSTOMFIELD_CONTEXT', 'Field is unavailable for this project or issue type', {field: id});
      old[id] = field.storedValue;
      fields.push(field);
    }
  }
  // Who enters a value, or leaves it empty on purpose, vouches for it.
  if (!creating) await noteKnownValues(tx.client, Object.keys(values).map(fieldId => ({issueId: issue.id, fieldId})));
  const transfers = batch?.transfers ?? await pendingFieldTransfers(tx.client, fields.map(({id}) => id));
  const before: SnapshotEntry[] = [];
  const after: SnapshotEntry[] = [];
  for (const field of fields) {
    const supplied = Object.hasOwn(values, field.id);
    const previous = old[field.id] ?? null;
    const transfer = transfers.get(field.id);
    const removingScope = transferRemovesScope(transfer, field.contextId);
    const expression=applicable.has(field.id) && field.pluginType?.valueExpression;
    if (expression && supplied)
      throw new ApiError(400,'PLUGIN_FIELD_READ_ONLY','The app calculates this field automatically',{field:field.id});
    if (context.typeChanged && removingScope && previous !== null && !transfer?.deleteField) throw transferPending();
    const retain = context.projectChanged && previous !== null;
    if (!creating && !supplied && !retain && !expression && !(context.typeChanged && previous === null)) continue;
    if (removingScope && !supplied) continue;
    if (supplied && (field.kind === 'readonly' || field.kind === 'hidden-switch') &&
        !(await access.can(actor, 'customfields.manage', {projectId: issue.projectId}, tx.client, 'write'))) {
      if (field.kind === 'hidden-switch')
        throw new ApiError(400, 'CUSTOMFIELD_CONTEXT', 'Field is unavailable for this project or issue type', {field: field.id});
      throw new ApiError(400, 'INVALID_INPUT', 'This field is read-only', {field: field.id});
    }
    const cacheKey = batch && JSON.stringify([field.id,previous]);
    let value = (batch && cacheKey && batch.validated.has(cacheKey)) ? batch.validated.get(cacheKey)! : await validatedValue(
      field,
      expression ? evaluatePluginFieldValue(expression,issue) : supplied ? values[field.id] : retain ? previous : field.defaultValue,
      issue.projectId,
      tx.client,
      access,
      actor,
      !supplied && !retain,
      previous,
    );
    if (batch && cacheKey) batch.validated.set(cacheKey,value);
    if (transferRemovesValue(transfer, value, field.contextId)) {
      if (supplied && JSON.stringify(value) !== JSON.stringify(previous)) throw transferPending();
      if (!supplied) value = null;
    }
    if (!supplied && value === null && field.defaultValue != null && (field.kind === 'user' || field.kind === 'users')) continue;
    if (applicable.has(field.id) && !removingScope && field.required && value === null)
      throw new ApiError(422, 'CUSTOMFIELD_REQUIRED', {template: 'Complete the required field: {value}', value: field.name}, {
        field: field.id,
      });
    if (canonicalJson(value) === canonicalJson(previous)) continue;
    if (isRichFieldValue(value) && typeof previous === 'string' &&
      canonicalJson(value) === canonicalJson(plainTextDocument(previous))) continue;
    if (typeof values[field.id] === 'string' && field.renderer === 'rich' && isRichFieldValue(previous)) {
      const replacement = isRichFieldValue(value) ? value : plainTextDocument(typeof value === 'string' ? value : '');
      context.lostNodes?.push(...lostDocumentNodes(previous, replacement));
    }
    if (batch) {
      batch.changes.push({issueId:issue.id,field,previous,value});
      continue;
    }
    if (value === null)
      await tx.client.query('DELETE FROM customfield_values WHERE issue_id=$1 AND field_id=$2', [
        issue.id,
        field.id,
      ]);
    else {
      const {column} = customFieldStorage[field.kind];
      await tx.client.query(
        `INSERT INTO customfield_values(issue_id,field_id,value,${column}) VALUES($1,$2,$3,$4)
         ON CONFLICT(issue_id,field_id) DO UPDATE SET value=excluded.value,${column}=excluded.${column}`,
        [issue.id, field.id, JSON.stringify(value), fieldValueColumn(value, field.kind)],
      );
    }
    const snapshot = {id: field.id, name: field.name, kind: field.kind};
    if (field.kind === 'hidden-switch') {
      await recordIssueChanges(tx, issue, actor.id,
        await fieldHistory([{...snapshot, value: previous}], [{...snapshot, value}], [field], tx.client));
      continue;
    }
    before.push({...snapshot, value: previous});
    after.push({...snapshot, value});

  }
  if (!after.length) return [];
  tx.publish({
    type: 'customfields.values.changed',
    payload: {
      projectId: issue.projectId,
      issueId: issue.id,
      actorId: actor.id,
      fieldIds: after.map(({id}) => id),
    },
  });
  return fieldHistory(before, after, fields, tx.client);
}

export async function assertTypeMigrationDefaults(client: IssueConnection, projectId: string, source: string, target: string) {
  const sourceFields = new Map((await applicableFields(client, projectId, source)).map((field) => [field.id, field]));
  const fields = (await applicableFields(client, projectId, target))
    .filter((field) => field.required && field.defaultValue == null && !sourceFields.get(field.id)?.required);
  for (const field of fields) {
    if ((await client.query(
      `SELECT 1 FROM issues i WHERE i.project_id=$1 AND i.type_id=$2 AND i.deleted_at IS NULL
       AND NOT EXISTS (SELECT FROM customfield_values v WHERE v.issue_id=i.id AND v.field_id=$3) LIMIT 1`,
      [projectId, source, field.id],
    )).rowCount) throw new ApiError(422, 'CUSTOMFIELD_REQUIRED', {template: 'Complete the required field: {value}', value: field.name}, {field: field.id});
  }
}

// A type migration initializes destination fields in bulk, preserving any values
// already stored for those fields under an earlier type.
export async function applyTypeMigrationFields(
  tx: Transaction, actor: Actor, access: AccessService, projectId: string, source: string, target: string, issueIds: string[],
) {
  const sourceFields = new Map((await applicableFields(tx.client, projectId, source, false, true)).map((field) => [field.id, field]));
  const fields = await applicableFields(tx.client, projectId, target, true, true);
  const transfers = await pendingFieldTransfers(tx.client, fields.map(({id}) => id));
  for (const field of fields) {
    const before = sourceFields.get(field.id);
    const transfer = transfers.get(field.id);
    if (transfer?.deleteField) continue;
    if (before?.contextId !== field.contextId && transferRemovesScope(transfer, field.contextId)) throw transferPending();
    const needsInitialization = !before || before.contextId !== field.contextId || (field.required && !before.required);
    if (!needsInitialization || (!field.required && field.defaultValue == null) || transferRemovesScope(transfer, field.contextId)) continue;
    let value = await validatedValue(field, field.defaultValue, projectId, tx.client, access, actor, true);
    if (transferRemovesValue(transfer, value, field.contextId)) value = null;
    if (value === null) {
      if (field.required && (await tx.client.query(
        `SELECT 1 FROM issues i WHERE i.id=ANY($1::uuid[]) AND i.deleted_at IS NULL
          AND NOT EXISTS (SELECT FROM customfield_values v WHERE v.issue_id=i.id AND v.field_id=$2) LIMIT 1`,
        [issueIds, field.id],
      )).rowCount)
        throw new ApiError(422, 'CUSTOMFIELD_REQUIRED', {template: 'Complete the required field: {value}', value: field.name}, {field: field.id});
      continue;
    }
    const snapshot = {id: field.id, name: field.name, kind: field.kind};
    const [change] = await fieldHistory([{...snapshot, value: null}], [{...snapshot, value}], [field], tx.client);
    const {column} = customFieldStorage[field.kind];
    await recordIssueChangesFrom(tx, actor.id, {
      cte: `inserted AS (
        INSERT INTO customfield_values(issue_id,field_id,value,${column})
        SELECT id,$2,$3,$4 FROM issues WHERE id=ANY($1::uuid[]) AND deleted_at IS NULL
        ON CONFLICT (issue_id,field_id) DO NOTHING RETURNING issue_id
      )`,
      sql: 'SELECT issue_id,$5::text AS field,to_jsonb($6::text) AS before,to_jsonb($7::text) AS after FROM inserted',
      values: [issueIds, field.id, JSON.stringify(value), fieldValueColumn(value, field.kind), change!.field, change!.before, change!.after],
    });
  }
}
