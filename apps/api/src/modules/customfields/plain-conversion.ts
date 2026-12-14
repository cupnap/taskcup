import {documentToText, type CustomFieldDefinition} from '@taskcup/shared';
import type {Transaction} from '../../core';
import {queueFieldTransfer} from './transfer';
import {isRichFieldValue} from './validation';

// A field that turns plain converts its context defaults at once and its issue values in the background.
// Returns whether the background conversion was queued: it announces the change when it finishes.
export async function convertFieldToPlainText(tx: Transaction, actorId: string, projectId: string | null, old: CustomFieldDefinition) {
  const {client} = tx;
  const {rows: contexts} = await client.query<{id: string; value: unknown}>(
    "SELECT id,default_value AS value FROM customfield_contexts WHERE field_id=$1 AND jsonb_typeof(default_value)='object'",
    [old.id],
  );
  if (contexts.length) await client.query(
    `UPDATE customfield_contexts c SET default_value=to_jsonb(x.text)
      FROM jsonb_to_recordset($1::jsonb) x(id uuid,text text) WHERE c.id=x.id`,
    [JSON.stringify(contexts.flatMap(({id, value}) => isRichFieldValue(value) ? [{id, text: documentToText(value)}] : []))],
  );
  if (!(await client.query("SELECT FROM customfield_values WHERE field_id=$1 AND jsonb_typeof(value)='object' LIMIT 1", [old.id])).rowCount)
    return false;
  await queueFieldTransfer(tx, actorId, projectId, {field: old, sourceIds: [], targetId: null, plainRenderer: true}, {
    type: 'customfields.definition.changed', payload: {fieldId: old.id, projectId: projectId ?? undefined, actorId, operation: 'updated'},
  });
  return true;
}
