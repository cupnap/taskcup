import {agentInstructionLimit} from '@taskcup/shared';
import type {PoolClient, QueryResult} from 'pg';
import {SecretKeys, SecretStore} from '../secrets';
import {oversizedInstructions, publicInstructions, type PublicInstructions} from './legacy-instructions';
import {legacyInstructionsRef, legacyNamedSecrets, legacySecretsRef, readNamedSecrets, writeNamedSecrets} from './named-secrets';
import {hiddenValue} from './secret-scan';

type Row = {id: string; instructions: string};

async function eachProfile(client: PoolClient, condition: string, work: (store: SecretStore, row: Row) => Promise<void>) {
  let after: string | null = null;
  let store: SecretStore | undefined;
  for (;;) {
    const {rows}: QueryResult<Row> = await client.query(`
      SELECT a.id,a.instructions FROM ai_agent_profiles a
      WHERE ($1::uuid IS NULL OR a.id>$1) AND a.deleted_at IS NULL AND ${condition}
      ORDER BY a.id LIMIT 100 FOR UPDATE`, [after]);
    if (!rows.length) return;
    store ??= new SecretStore(new SecretKeys());
    for (const row of rows) {
      after = row.id;
      await work(store, row);
    }
  }
}

// When the migrated text cannot be published, retain the original in the encrypted store.
async function publish(store: SecretStore, client: PoolClient, id: string, sealed: string, text: Awaited<ReturnType<PublicInstructions>>) {
  if (typeof text === 'string') {
    await client.query('UPDATE ai_agent_profiles SET instructions=$2 WHERE id=$1', [id, text]);
    await store.remove(client, legacyInstructionsRef(id));
    return;
  }
  await store.put(client, legacyInstructionsRef(id), sealed);
  await client.query('UPDATE ai_agent_profiles SET instructions=$2,enabled=false WHERE id=$1', [id, hiddenValue]);
  if (text === oversizedInstructions) {
    console.warn(`Agent ${id}: migrated instructions exceed the ${agentInstructionLimit}-character limit. ` +
      'The original instructions were preserved encrypted and the agent was disabled. Shorten the instructions before re-enabling it.');
  }
}

export async function migrateNamedAgentSecrets(client: PoolClient, replace: PublicInstructions = publicInstructions) {
  await eachProfile(client, 'true', async (store, {id, instructions: shown}) => {
    const instructions = await store.read(client, legacyInstructionsRef(id));
    const legacy = await store.read(client, legacySecretsRef(id));
    // A profile without the old records is already migrated; a sealed text stays until the agent is deleted.
    if ((instructions === null && legacy === null) || (legacy === null && shown !== '')) return;
    const secrets = legacyNamedSecrets(legacy === null ? [] : decodeLegacyValues(legacy));
    await writeNamedSecrets(store, client, id, secrets);
    await publish(store, client, id, instructions ?? '', await replace(instructions ?? '', secrets));
    await store.remove(client, legacySecretsRef(id));
  });
}

// Rows that nobody saved after 3409: its transaction wrote the row and its own record. A restore in one
// transaction gives every record the same writer, and then no row can be told apart.
const writtenByMigration = `a.xmin=(SELECT m.xmin FROM taskcup_migrations m WHERE m.name='3409_ai_agents_named_secrets.sql'
  AND NOT EXISTS (SELECT FROM taskcup_migrations o WHERE o.xmin=m.xmin AND o.name<>m.name))`;

// Earlier runs of the migration above compared fewer spellings of the values it moved.
export async function repairMigratedInstructions(client: PoolClient, replace: PublicInstructions = publicInstructions) {
  await eachProfile(client, writtenByMigration, async (store, {id, instructions}) => {
    const {current} = await readNamedSecrets(store, client, id);
    if (instructions === hiddenValue || (!Object.keys(current).length && instructions.length <= agentInstructionLimit)) return;
    const text = await replace(instructions, {current, retired: []});
    if (text !== instructions) await publish(store, client, id, instructions, text);
  });
}

function decodeLegacyValues(encoded: string): string[] {
  try {
    const values: unknown = JSON.parse(encoded);
    if (Array.isArray(values) && values.every(value => typeof value === 'string')) return values as string[];
  } catch {
    // A parse error may include part of the confidential JSON.
  }
  throw Error('Legacy agent secret storage is invalid');
}
