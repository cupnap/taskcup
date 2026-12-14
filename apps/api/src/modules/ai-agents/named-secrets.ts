import type {PoolClient} from 'pg';
import {agentSecretLimits, type AgentProfileInput} from '@taskcup/shared';
import {ApiError} from '../../core';
import type {MessageTemplate} from '../../core/errors';
import {SecretStore} from '../secrets';
import {newPrintKey, valuePrints, type PrintKey} from './secret-prints';
import {hiddenValue, inlineScan, type ScanItem, type ScanRequest, type ScanResult, type SecretScan} from './secret-scan';

export type RetiredRevision = {at: number; prints: string[]};
export type NamedSecrets = {
  current: Record<string, string>;
  // Fingerprints of values replaced in recent revisions: old values can still appear in issue text and session history.
  retired: RetiredRevision[];
  key?: PrintKey;
};
export const retiredSecretLimits = {revisions: 10, days: 90};
const retiredMs = retiredSecretLimits.days * 86_400_000;

export const namedSecretsRef = (id: string) => ({namespace: 'ai-agents.named-secrets', reference: id});
export const legacyInstructionsRef = (id: string) => ({namespace: 'ai-agents.profile', reference: id});
export const legacySecretsRef = (id: string) => ({namespace: 'ai-agents.profile-secrets', reference: id});

const recent = (revisions: RetiredRevision[], now: number) =>
  revisions.filter(revision => revision.prints.length && now - revision.at <= retiredMs).slice(-retiredSecretLimits.revisions);

// Storage written before fingerprints kept retired values as plain text: they are fingerprinted on read.
function stored(value: unknown, now: number): NamedSecrets {
  const record = value as {current?: Record<string, string> | null; retired?: unknown; key?: PrintKey} | null;
  if (!record || typeof record.current !== 'object' || !record.current || !Array.isArray(record.retired))
    throw Error('Agent secret storage is invalid');
  const items: unknown[] = record.retired;
  const plain = items.filter((item): item is string => typeof item === 'string');
  const key = record.key ?? (plain.length ? newPrintKey() : undefined);
  const revisions = items.filter((item): item is RetiredRevision => typeof item === 'object' && item !== null);
  if (plain.length) revisions.push({at: now, prints: [...new Set(plain
    .slice(-retiredSecretLimits.revisions * agentSecretLimits.count).flatMap(item => valuePrints(item, key!)))]});
  return {current: record.current, retired: recent(revisions, now), ...(key && {key})};
}

export async function readNamedSecrets(store: SecretStore, client: Pick<PoolClient, 'query'>, id: string, now = Date.now()): Promise<NamedSecrets> {
  const value = await store.read(client, namedSecretsRef(id));
  if (value === null) return {current: {}, retired: []};
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { throw Error('Agent secret storage is invalid'); }
  return stored(parsed, now);
}

export async function writeNamedSecrets(store: SecretStore, client: PoolClient, id: string, secrets: NamedSecrets) {
  if (Object.keys(secrets.current).length || secrets.retired.length)
    await store.put(client, namedSecretsRef(id), JSON.stringify(secrets));
  else await store.remove(client, namedSecretsRef(id));
}

export function legacyNamedSecrets(values: readonly string[]): NamedSecrets {
  return {current: Object.fromEntries(values.map((value, index) => ['legacy-' + (index + 1), value])), retired: []};
}

export const invalidAgentSecret = (message: string | MessageTemplate = 'Check the agent secret names, values and action settings') =>
  new ApiError(400, 'INVALID_INPUT', message);

export function replaceNamedSecrets(old: NamedSecrets, input: AgentProfileInput['secrets'], now = Date.now()): NamedSecrets {
  if (!input) return old;
  const entries = input.map((item, index) => {
    if (typeof item === 'string') return ['legacy-' + (index + 1), item] as const;
    const value = item.value ?? (Object.hasOwn(old.current, item.name) ? old.current[item.name] : undefined);
    if (value === undefined) throw invalidAgentSecret({template: 'Enter a value for the secret {value}', value: item.name});
    return [item.name, value] as const;
  });
  const key = old.key ?? newPrintKey();
  const kept = new Set(entries.flatMap(([, value]) => valuePrints(value, key)));
  const leaving = [...new Set(Object.values(old.current).flatMap(value => valuePrints(value, key)))].filter(print => !kept.has(print));
  const revisions = old.retired.map(({at, prints}) => ({at, prints: prints.filter(print => !kept.has(print))}));
  if (leaving.length) revisions.push({at: now, prints: leaving});
  return {current: Object.fromEntries(entries), retired: recent(revisions, now), key};
}

type Scanned = Omit<ScanRequest, 'items'>;

// Matches the exact values of current and recently retired secrets, also in their simple encodings.
export class AgentSecretFilter {
  private readonly secrets: Scanned;

  constructor(secrets: NamedSecrets, private readonly scan: SecretScan = inlineScan, owner = '') {
    this.secrets = {
      owner, key: secrets.key ?? newPrintKey(), current: Object.entries(secrets.current),
      retired: secrets.retired.flatMap(revision => revision.prints),
    };
  }

  private run(items: ScanItem[]): Promise<ScanResult[]> {
    const {current, retired} = this.secrets;
    return items.length && (current.length || retired.length) ? this.scan({...this.secrets, items}) :
      Promise.resolve(items.map(({op, text}) => op === 'contains' ? false : text));
  }

  // null: the text is too complex to check.
  async containsEach(texts: readonly string[]) {
    return await this.run(texts.map(text => ({op: 'contains', text}))) as (boolean | null)[];
  }

  async contains(text: string) {
    return (await this.containsEach([text]))[0] !== false;
  }

  async redactAll(texts: readonly string[]) {
    return (await this.run(texts.map(text => ({op: 'redact', text})))).map(result => result === null ? hiddenValue : String(result));
  }

  async redact(text: string) {
    return (await this.redactAll([text]))[0]!;
  }

  // Values typed into instructions become references; retired values are hidden. null: too complex to check.
  async instructions(text: string) {
    return (await this.run([{op: 'instructions', text}]))[0] as string | null;
  }

  async modelData(value: unknown) {
    const items: ScanItem[] = [];
    walk(value, 0, (op, text) => { items.push({op, text}); return text; });
    const results = await this.run(items);
    let next = 0;
    return walk(value, 0, op => {
      const result = results[next++];
      if (op === 'contains') return result === false ? undefined : hiddenValue;
      return result === null ? hiddenValue : String(result);
    });
  }
}

type Leaf = (op: 'contains' | 'redact', text: string) => string | undefined;

function walk(value: unknown, depth: number, leaf: Leaf): unknown {
  if (depth > 24) return null;
  if (typeof value === 'string') return leaf('redact', value);
  if (typeof value === 'number' || typeof value === 'boolean') return leaf('contains', String(value)) ?? value;
  if (Array.isArray(value)) return value.map(item => walk(item, depth + 1, leaf));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [leaf('redact', key), walk(item, depth + 1, leaf)]));
  return value;
}
