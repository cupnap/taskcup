import {checkDocument, documentToText, customFieldChoices, idSchema, isVersionCustomField, type CustomFieldDefinition, type CustomFieldKind} from '@taskcup/shared';
import type {IssueConnection} from '../issues';
import {isRichFieldValue, type FieldValue} from './validation';
import {effectiveFieldsSql} from './registry';

type Field = Pick<CustomFieldDefinition, 'id' | 'kind' | 'options'>;
export type SnapshotEntry = {
  id: string;
  name: string;
  value: FieldValue;
  kind?: CustomFieldKind;
  displayValue?: string | string[];
  textProjection?: string;
};

function isReference(kind: CustomFieldKind | undefined) {
  return customFieldChoices.some((choice) => choice === kind) ||
    kind === 'user' || kind === 'users' || kind === 'group' || kind === 'groups' || kind === 'project' || (kind !== undefined && isVersionCustomField(kind));
}

function referenceKind(entry: SnapshotEntry, field?: Field) {
  if (entry.kind) return entry.kind;
  // Untyped legacy entries can predate a change of field kind. Only IDs are references.
  if ([entry.value].flat().every((value) => idSchema.safeParse(value).success)) return field?.kind;
}

async function resolveNames(entries: SnapshotEntry[], fields: Field[], client: IssueConnection) {
  const definitions = new Map(fields.map((f) => [f.id, f]));
  const optionNames = new Map(fields.map(({id, options}) => [id, new Map(options.map(option => [option.id, option.name]))]));
  const referenceTables = {user:'users',users:'users',group:'permission_groups',groups:'permission_groups',project:'projects',version:'release_versions',versions:'release_versions'} as const;
  const references = new Map<string, Set<string>>();
  for (const entry of entries) {
    const kind = referenceKind(entry, definitions.get(entry.id));
    const table = kind && Object.hasOwn(referenceTables, kind) && referenceTables[kind as keyof typeof referenceTables];
    if (!table || entry.displayValue !== undefined) continue;
    const ids = references.get(table) ?? new Set<string>();
    for (const id of [entry.value].flat()) if (typeof id === 'string' && idSchema.safeParse(id).success) ids.add(id);
    references.set(table, ids);
  }
  const namesByTable = new Map<string, Map<string, string>>();
  for (const [table, ids] of references) {
    const {rows} = await client.query<{id: string; name: string}>(
      'SELECT id,name FROM ' + table + ' WHERE id=ANY($1::uuid[])', [[...ids]],
    );
    namesByTable.set(table, new Map(rows.map(({id, name}) => [id, name])));
  }

  return entries.map((entry) => {
    if (isRichFieldValue(entry.value)) {
      const checked = checkDocument(entry.value);
      return checked.ok ? {...entry, textProjection: documentToText(checked.document)} : entry;
    }
    const field = definitions.get(entry.id);
    const kind = referenceKind(entry, field);
    if (entry.value == null || !isReference(kind)) return entry;
    const table = kind && Object.hasOwn(referenceTables, kind) && referenceTables[kind as keyof typeof referenceTables];
    if (table && entry.displayValue !== undefined) return entry;
    const names = table ? namesByTable.get(table) : optionNames.get(entry.id);
    const saved = [entry.displayValue].flat();
    const labels = [entry.value].flat().map((id, i) => names?.get(String(id)) ?? saved[i] ?? '—');
    return {...entry, displayValue: Array.isArray(entry.value) ? labels : labels[0]};
  });
}

export async function fieldHistory(before: SnapshotEntry[], after: SnapshotEntry[], fields: Field[], client: IssueConnection) {
  const entries = await resolveNames([...before, ...after], fields, client);
  return after.map(({id}, i) => ({
    field: 'customFields.' + id,
    before: JSON.stringify([entries[i]]),
    after: JSON.stringify([entries[i + before.length]]),
  }));
}

function parseSnapshot(input: unknown) {
  if (typeof input !== 'string') return undefined;
  try {
    const snapshot: unknown = JSON.parse(input);
    if (Array.isArray(snapshot) && snapshot.every((e) => e && typeof e === 'object' && typeof e.id === 'string'))
      return snapshot as SnapshotEntry[];
  } catch {
    return undefined;
  }
}

function valueText(entry: SnapshotEntry) {
  const value = entry.displayValue ?? entry.value;
  if (value == null) return null;
  if (isRichFieldValue(value)) return entry.textProjection ?? JSON.stringify(value);
  return Array.isArray(value) ? value.join(', ') || null : String(value);
}

export async function formatSnapshot(inputs: readonly unknown[], {client, issueId}: {client: IssueConnection; issueId: string}) {
  // Earlier history entries can contain several fields without the kind or a saved display name.
  const snapshots = inputs.map(parseSnapshot);
  const entries = snapshots.flatMap((snapshot) => snapshot ?? []);
  const refs = [...new Set(entries.filter((e) => e.value != null && (!e.kind || isReference(e.kind))).map((e) => e.id))];
  const resolved = refs.length
    ? await resolveNames(entries, (await client.query<Field>(
      `SELECT f.id,f.kind,f.options FROM issues i
       CROSS JOIN LATERAL (${effectiveFieldsSql('i.project_id', 'i.type_id')}) f
       WHERE i.id=$2 AND f.id=ANY($1::uuid[])`,
      [refs.filter((id) => idSchema.safeParse(id).success), issueId],
    )).rows, client)
    : entries;
  let offset = 0;
  return snapshots.map((snapshot, index) => {
    if (!snapshot) {
      const input = inputs[index];
      return input == null ? null : typeof input === 'string' ? input : JSON.stringify(input);
    }
    const own = resolved.slice(offset, offset += snapshot.length);
    const [entry] = own;
    if (own.length === 1 && entry?.name) return {fieldName: entry.name, text: valueText(entry)};
    return own.map((item) => String(item.name ?? '') + ' — ' + (valueText(item) ?? '—')).join('\n') || null;
  });
}
