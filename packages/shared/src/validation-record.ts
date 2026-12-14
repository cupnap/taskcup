import {z} from 'zod';

const TaskcupRecord = z.core.$constructor<z.ZodRecord>('TaskcupRecord', (record, def) => {
  z.ZodRecord.init(record, def);
  const parse = record._zod.parse;
  record._zod.parse = (payload, context) => {
    if (z.core.util.getParsedType(payload.value) !== 'object') return parse(payload, context);
    const input = payload.value as Record<string, unknown>;
    const output: Record<PropertyKey, unknown> = {};
    payload.value = output;
    type Entry = readonly [string, z.core.ParsePayload, z.core.ParsePayload];
    const pending: Promise<Entry>[] = [];
    function finishEntry(name: string, key: z.core.ParsePayload, value: z.core.ParsePayload) {
      for (const issue of z.core.util.prefixIssues(name, key.issues)) payload.issues.push(issue);
      for (const issue of z.core.util.prefixIssues(name, value.issues)) payload.issues.push(issue);
      const property = key.value;
      if (property !== '__proto__' && (typeof property === 'string' || typeof property === 'number' || typeof property === 'symbol')) {
        output[property] = value.value;
      }
    }
    // Validate the value even when its key is invalid so both field diagnostics are available.
    for (const name in input) {
      const key = def.keyType._zod.run({value: name, issues: []}, context);
      const value = def.valueType._zod.run({value: input[name], issues: []}, context);
      if (pending.length || key instanceof Promise || value instanceof Promise) {
        pending.push(Promise.all([Promise.resolve(key), Promise.resolve(value)]).then(([k, v]) => [name, k, v]));
      } else {
        finishEntry(name, key, value);
      }
    }
    if (!pending.length) return payload;
    return Promise.all(pending).then(entries => {
      for (const entry of entries) finishEntry(...entry);
      return payload;
    });
  };
});

type SparseKey<Key extends z.core.$ZodRecordKey> = string extends z.output<Key> ? Key : Key & z.core.$partial;

export function taskcupRecord<Key extends z.core.$ZodRecordKey, Value extends z.ZodType>(key: Key, value: Value) {
  return new TaskcupRecord({type: 'record', keyType: key, valueType: value, partial: true}) as z.ZodRecord<SparseKey<Key>, Value>;
}
