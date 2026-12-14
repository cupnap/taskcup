import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';
import {promisify} from 'node:util';
import {agentInstructionLimit, agentProfileInputSchema} from '@taskcup/shared';
import {Pool, type PoolClient} from 'pg';
import {migrate} from '../src/migrate';
import {publicInstructions} from '../src/modules/ai-agents/legacy-instructions';
import {migrateNamedAgentSecrets, repairMigratedInstructions} from '../src/modules/ai-agents/migrate-named-secrets';
import {AgentSecretFilter, legacyNamedSecrets} from '../src/modules/ai-agents/named-secrets';
import {SecretKeys, SecretStore} from '../src/modules/secrets';

test('agent migrations preserve the seeded instance and accept an existing task as the session target', async () => {
  const target = new URL(process.env.DATABASE_URL!);
  assert.ok(target.pathname.endsWith('_test'));
  const admin = new Pool({connectionString: target.href});
  const name = 'taskcup_case_' + randomUUID().replaceAll('-', '');
  target.pathname = '/' + name;
  const pool = new Pool({connectionString: target.href});
  const snapshot = async () => ({
    users: (await pool.query('SELECT to_jsonb(u) AS row FROM users u ORDER BY id')).rows,
    projects: (await pool.query('SELECT to_jsonb(p) AS row FROM projects p ORDER BY id')).rows,
    issues: (await pool.query('SELECT to_jsonb(i) AS row FROM issues i ORDER BY id')).rows,
  });
  try {
    await admin.query('CREATE DATABASE ' + name);
    await migrate(pool, '3400');
    await promisify(execFile)('pnpm', ['run', 'seed'], {cwd: join(__dirname, '..'), timeout: 30000, env: {
      ...process.env, DATABASE_URL: target.href, DEMO_ADMIN_PASSWORD: 'test-admin-password', DEMO_USER_PASSWORD: 'test-user-password',
    }});
    await pool.query(`INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id)
      SELECT p.id,1,'Подготовить план переноса витрины',t.id,s.id,r.id,p.lead_id FROM projects p
      JOIN issue_types t ON t.project_id=p.id AND t.is_default JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
      JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default`);
    const before = await snapshot();
    assert.ok(before.issues.length > 0);
    await migrate(pool, '3402');
    await migrate(pool, '3402');
    assert.deepEqual(await snapshot(), before);
    const {rows: [session]} = await pool.query(`WITH actor AS (
      INSERT INTO users(name,email,service_account) VALUES('Агент проверки','seed-agent@service.invalid',true) RETURNING id
    ), existing AS (
      SELECT id,project_id,author_id FROM issues ORDER BY id LIMIT 1
    ), agent AS (
      INSERT INTO ai_agent_profiles(project_id,account_id,name,description,enabled)
      SELECT existing.project_id,actor.id,'Агент проверки','',true FROM existing,actor RETURNING id
    )
    INSERT INTO ai_agent_sessions(agent_id,issue_id,owner_id,owner_credential,agent_version)
    SELECT agent.id,existing.id,existing.author_id,'{}',1 FROM agent,existing RETURNING id,agent_id,state`);
    assert.equal(session?.state, 'queued');
    const afterLegacyAgent=await snapshot();
    await migrate(pool, '3405');
    await migrate(pool, '3405');
    assert.deepEqual(await snapshot(),afterLegacyAgent);
    const {rows:[legacy]}=await pool.query(`SELECT a.execution,s.state,s.invocation,s.job_id FROM ai_agent_sessions s
      JOIN ai_agent_profiles a ON a.id=s.agent_id WHERE s.id=$1`,[session?.id]);
    assert.deepEqual(legacy,{execution:'external',state:'queued',invocation:'private',job_id:null});
    await migrate(pool, '3409');
    const vault = new SecretStore(new SecretKeys());
    const id = session!.agent_id as string;
    const values = ['ключ накладной № 48391', 'qa-depot-auth-7842'];
    const instructions = 'Сверь поставку с кодом ' + values[0] + ' и ключом ' + values[1] + '.';
    await vault.put(pool, {namespace: 'ai-agents.profile', reference: id}, instructions);
    await vault.put(pool, {namespace: 'ai-agents.profile-secrets', reference: id}, JSON.stringify(values));
    await migrate(pool, '3410');
    await migrate(pool, '3410');
    const {rows: [migrated]} = await pool.query<{profile: {instructions?: string}}>(
      'SELECT to_jsonb(a) AS profile FROM ai_agent_profiles a WHERE id=$1', [id]);
    assert.equal(migrated?.profile.instructions, 'Сверь поставку с кодом {{secret.legacy-1}} и ключом {{secret.legacy-2}}.');
    assert.equal(await vault.read(pool, {namespace: 'ai-agents.named-secrets', reference: id}),
      JSON.stringify({current: {'legacy-1': values[0], 'legacy-2': values[1]}, retired: []}));
    assert.equal(await vault.read(pool, {namespace: 'ai-agents.profile-secrets', reference: id}), null);
    assert.equal(await vault.read(pool, {namespace: 'ai-agents.profile', reference: id}), null);
    assert.deepEqual(await snapshot(), afterLegacyAgent);
  } finally {
    await pool.end();
    await admin.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)');
    await admin.end();
  }
});

async function legacyDatabase(t: TestContext) {
  const target = new URL(process.env.DATABASE_URL!);
  const admin = new Pool({connectionString: target.href});
  const name = 'taskcup_case_' + randomUUID().replaceAll('-', '');
  target.pathname = '/' + name;
  const pool = new Pool({connectionString: target.href});
  t.after(async () => {
    await pool.end();
    await admin.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)');
    await admin.end();
  });
  await admin.query('CREATE DATABASE ' + name);
  await migrate(pool, '3400');
  await promisify(execFile)('pnpm', ['run', 'seed'], {cwd: join(__dirname, '..'), timeout: 30000, env: {
    ...process.env, DATABASE_URL: target.href, DEMO_ADMIN_PASSWORD: 'test-admin-password', DEMO_USER_PASSWORD: 'test-user-password',
  }});
  await migrate(pool, '3409');
  const vault = new SecretStore(new SecretKeys());
  async function profile(label: string, instructions: string | null, secrets: string[] | null) {
    const {rows: [agent]} = await pool.query<{id: string}>(`WITH actor AS (
      INSERT INTO users(name,email,service_account) VALUES($1,$2,true) RETURNING id)
      INSERT INTO ai_agent_profiles(project_id,account_id,name,description,enabled)
      SELECT (SELECT id FROM projects ORDER BY id LIMIT 1),actor.id,$1,'',true FROM actor RETURNING id`,
    [label, randomUUID() + '@service.invalid']);
    if (instructions !== null) await vault.put(pool, {namespace: 'ai-agents.profile', reference: agent!.id}, instructions);
    if (secrets !== null) await vault.put(pool, {namespace: 'ai-agents.profile-secrets', reference: agent!.id}, JSON.stringify(secrets));
    return agent!.id;
  }
  async function read(id: string) {
    const {rows: [row]} = await pool.query<{instructions: string; enabled: boolean}>(
      'SELECT instructions,enabled FROM ai_agent_profiles WHERE id=$1', [id]);
    return {...row!, secrets: await vault.read(pool, {namespace: 'ai-agents.named-secrets', reference: id}),
      sealed: await vault.read(pool, {namespace: 'ai-agents.profile', reference: id})};
  }
  async function inTransaction(work: (client: PoolClient) => Promise<void>) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await work(client);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  }
  return {pool, vault, profile, read, inTransaction};
}

test('legacy secret migration replaces every case and ё variant with a reference and a repeated run changes nothing', async () => {
  const target = new URL(process.env.DATABASE_URL!);
  const admin = new Pool({connectionString: target.href});
  const name = 'taskcup_case_' + randomUUID().replaceAll('-', '');
  target.pathname = '/' + name;
  const pool = new Pool({connectionString: target.href});
  const vault = new SecretStore(new SecretKeys());
  try {
    await admin.query('CREATE DATABASE ' + name);
    await migrate(pool, '3400');
    await promisify(execFile)('pnpm', ['run', 'seed'], {cwd: join(__dirname, '..'), timeout: 30000, env: {
      ...process.env, DATABASE_URL: target.href, DEMO_ADMIN_PASSWORD: 'test-admin-password', DEMO_USER_PASSWORD: 'test-user-password',
    }});
    await migrate(pool, '3409');
    const {rows: [agent]} = await pool.query<{id: string}>(`WITH actor AS (
      INSERT INTO users(name,email,service_account) VALUES('Склад','legacy-case@service.invalid',true) RETURNING id)
      INSERT INTO ai_agent_profiles(project_id,account_id,name,description,enabled)
      SELECT (SELECT id FROM projects ORDER BY id LIMIT 1),actor.id,'Склад','',true FROM actor RETURNING id`);
    const id = agent!.id;
    const values = ['согласованный черновик', 'РАМПА7781', 'елка-12', 'secret'];
    await vault.put(pool, {namespace: 'ai-agents.profile', reference: id}, 'Пароль поставщика: согласованный черновик. ' +
      'Согласованный черновик никому не называй. СОГЛАСОВАННЫЙ ЧЕРНОВИК — только для склада. Код Рампа7781 (в списке РАМПА7781). ' +
      'Ещё: соглашение «Ёлка-12», ЁЛКА-12 и ﬁ-ligature. Ключ интеграции: secret, SECRET.');
    await vault.put(pool, {namespace: 'ai-agents.profile-secrets', reference: id}, JSON.stringify(values));
    await migrate(pool, '3410');
    const read = async () => ({
      instructions: (await pool.query<{instructions: string}>('SELECT instructions FROM ai_agent_profiles WHERE id=$1', [id])).rows[0]!.instructions,
      secrets: await vault.read(pool, {namespace: 'ai-agents.named-secrets', reference: id}),
    });
    const migrated = await read();
    assert.equal(migrated.instructions, 'Пароль поставщика: {{secret.legacy-1}}. {{secret.legacy-1}} никому не называй. ' +
      '{{secret.legacy-1}} — только для склада. Код {{secret.legacy-2}} (в списке {{secret.legacy-2}}). ' +
      'Ещё: соглашение «{{secret.legacy-3}}», {{secret.legacy-3}} и ﬁ-ligature. Ключ интеграции: {{secret.legacy-4}}, {{secret.legacy-4}}.');
    assert.deepEqual(JSON.parse(migrated.secrets!).current, {'legacy-1': values[0], 'legacy-2': values[1], 'legacy-3': values[2], 'legacy-4': values[3]});
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await migrateNamedAgentSecrets(client);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    assert.deepEqual(await read(), migrated);
  } finally {
    await pool.end();
    await admin.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)');
    await admin.end();
  }
});

const base64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
const longInstructions = 'Проверьте поставку, сверку накладных и приёмку на рампе. '.repeat(200).slice(0, 11_400);
// The whole text became "…", or a variant the old filter recognized stayed public.
const legacyCases: {name: string; secrets: string[]; text: string; expected: string}[] = [
  {name: 'decomposed letters', secrets: ['йодный ключ'],
    text: ('Отвечай вежливо. Пароль склада — йодный ключ. Про сроки — к Ольге.').normalize('NFD'),
    expected: 'Отвечай вежливо. Пароль склада — '.normalize('NFD') + '{{secret.legacy-1}}' + '. Про сроки — к Ольге.'.normalize('NFD')},
  {name: 'decomposed letters in another case', secrets: ['йодный ключ'],
    text: 'Отвечай вежливо. Йодный ключ не называй. Про сроки — к Ольге.'.normalize('NFD'),
    expected: 'Отвечай вежливо. '.normalize('NFD') + '{{secret.legacy-1}}' + ' не называй. Про сроки — к Ольге.'.normalize('NFD')},
  {name: 'a decomposed value in composed text', secrets: ['йодный ключ'.normalize('NFD')],
    text: 'Пароль — ЙОДНЫЙ КЛЮЧ. Отвечай кратко.', expected: 'Пароль — {{secret.legacy-1}}. Отвечай кратко.'},
  {name: 'zero-width characters', secrets: ['рампа7781'], text: 'Пароль: рам\u200bпа\u00ad77\u206081. Отвечай кратко.',
    expected: 'Пароль: {{secret.legacy-1}}. Отвечай кратко.'},
  {name: 'a zero-width character inside a decomposed letter', secrets: ['йодный ключ'], text: 'Пароль: И\u200b\u0306одный ключ.'.normalize('NFD'),
    expected: 'Пароль: И\u200b\u0306одный ключ.'.normalize('NFD')},
  {name: 'full width and other digits', secrets: ['ramp7781'], text: 'Код ＲＡＭＰ7781 или ramp٧٧٨١ только складу.',
    expected: 'Код {{secret.legacy-1}} или {{secret.legacy-1}} только складу.'},
  {name: 'base64 of a prefixed value', secrets: ['token-77-qa'],
    text: longInstructions + ' Заголовок: ' + base64('Bearer token-77-qa') + '. Отвечай кратко.', expected: ''},
  {name: 'several encoded values between references', secrets: ['token-77-qa', 'secret'],
    text: 'Ключ secret. Заголовок ' + base64('svc:token-77-qa') + ', байты ' + Buffer.from('token-77-qa').toString('hex').match(/../g)!.join(' ') +
      ', адрес https://depot.example/?t=token%2D77%2Dqa&x=1. Отвечай кратко.', expected: ''},
  {name: 'honest text', secrets: ['ghp_9Qk2vT7mZx4LrB8sWn1YcD6fHj3GpEa0KuRt'], text: longInstructions, expected: longInstructions},
];

test('legacy instructions keep everything except the secrets themselves', async t => {
  const f = await legacyDatabase(t);
  const ids = new Map<string, string>();
  for (const item of legacyCases) ids.set(item.name, await f.profile(item.name, item.text, item.secrets));
  await migrate(f.pool, '3410');
  for (const {name, secrets, text, expected} of legacyCases) {
    const {instructions, enabled} = await f.read(ids.get(name)!);
    assert.equal(enabled, true, name);
    if (expected) assert.equal(instructions, expected, name);
    const filter = new AgentSecretFilter(legacyNamedSecrets(secrets));
    if (!name.includes('inside a decomposed')) assert.equal(await filter.contains(instructions), false, name);
    assert.ok(instructions.endsWith(text.slice(-5)), name + ' lost its end');
  }
  const prefixed = (await f.read(ids.get('base64 of a prefixed value')!)).instructions;
  assert.ok(prefixed.startsWith(longInstructions + ' Заголовок: ') && prefixed.endsWith('…. Отвечай кратко.'), prefixed.slice(-80));
  const several = (await f.read(ids.get('several encoded values between references')!)).instructions;
  assert.match(several, /^Ключ \{\{secret\.legacy-2\}\}\. Заголовок \S*…\S*, байты …, адрес https:\/\/depot\.example\/\?t=…&x=1\. Отвечай кратко\.$/);
  const before = await Promise.all([...ids.values()].map(f.read));
  await f.inTransaction(migrateNamedAgentSecrets);
  assert.deepEqual(await Promise.all([...ids.values()].map(f.read)), before);
});

// The release before 3413 ran 3409 with a narrower comparison: these are its stored results.
async function earlierRelease(f: Awaited<ReturnType<typeof legacyDatabase>>, items: {instructions: string; secrets: string[]}[]) {
  const ids: string[] = [];
  for (let index = 0; index < items.length; index++) ids.push(await f.profile('Склад', null, null));
  const sql = await readFile(join(__dirname, '../migrations/ai-agents/3409_ai_agents_named_secrets.sql'), 'utf8');
  await f.inTransaction(async client => {
    await client.query(sql);
    for (const [index, {instructions, secrets}] of items.entries()) {
      await f.vault.put(client, {namespace: 'ai-agents.named-secrets', reference: ids[index]!}, JSON.stringify(legacyNamedSecrets(secrets)));
      await client.query('UPDATE ai_agent_profiles SET instructions=$2 WHERE id=$1', [ids[index], instructions]);
    }
    await client.query("INSERT INTO taskcup_migrations(name) VALUES('3409_ai_agents_named_secrets.sql')");
  });
  return ids;
}

const repaired: {name: string; secrets: string[]; stored: string; expected: string}[] = [
  {name: 'a spelling the earlier run left public', secrets: ['йодный ключ'],
    stored: 'Отвечай вежливо. Йодный ключ не называй.'.normalize('NFD'),
    expected: 'Отвечай вежливо. '.normalize('NFD') + '{{secret.legacy-1}}' + ' не называй.'.normalize('NFD')},
  {name: 'zero-width characters', secrets: ['рампа7781'], stored: 'Пароль: рам​па7781 и {{secret.legacy-1}}.',
    expected: 'Пароль: {{secret.legacy-1}} и {{secret.legacy-1}}.'},
  {name: 'a lost text', secrets: ['йодный ключ'], stored: '…', expected: '…'},
];

const longReferenceText = 'Код {{secret.legacy-1}}: склад {{secret.legacy-1}}, рампа. '.repeat(240).trim();
const longOriginalText = longReferenceText.replaceAll('{{secret.legacy-1}}', '777');

// Words that occur inside a reference broke the reference.
const referenceWords: {name: string; secrets: string[]; text: string; expected: string}[] = [
  {name: 'secret', secrets: ['secret'], text: 'Ключ secret для склада.', expected: 'Ключ {{secret.legacy-1}} для склада.'},
  {name: 'legacy', secrets: ['legacy', 'рампа7781'], text: 'Система legacy, код рампа7781.', expected: 'Система {{secret.legacy-1}}, код {{secret.legacy-2}}.'},
  {name: 'leg', secrets: ['leg'], text: 'Код leg-7 не называй.', expected: 'Код {{secret.legacy-1}}-7 не называй.'},
  {name: 'ret', secrets: ['ret', 'рампа7781'], text: 'Код ret и код рампа7781.', expected: 'Код {{secret.legacy-1}} и код {{secret.legacy-2}}.'},
  {name: 'all of them', secrets: ['secret', 'legacy', 'leg-', 'ret'], text: 'secret, legacy, leg-7, ret.',
    // Overlapping values (ret inside secret) have always been hidden.
    expected: '…, {{secret.legacy-2}}, {{secret.legacy-3}}7, {{secret.legacy-4}}.'},
];

test('the complete migration of a clean database keeps references to secrets named like their own parts', async t => {
  const f = await legacyDatabase(t);
  const ids: string[] = [];
  for (const {name, text, secrets} of referenceWords) ids.push(await f.profile(name, text, secrets));
  await migrate(f.pool);
  const state = () => Promise.all(ids.map(f.read));
  const migrated = await state();
  for (const [index, {name, expected}] of referenceWords.entries()) {
    assert.equal(migrated[index]!.instructions, expected, name);
    assert.equal(migrated[index]!.enabled, true, name);
  }
  await f.inTransaction(migrateNamedAgentSecrets);
  await f.inTransaction(repairMigratedInstructions);
  await f.inTransaction(repairMigratedInstructions);
  assert.deepEqual(await state(), migrated);
  for (const [index, {name, expected, secrets}] of referenceWords.entries())
    assert.equal(await publicInstructions(expected, legacyNamedSecrets(secrets)), expected, name + ' ' + index);
});

test('a later migration repairs instructions that an earlier run of the secret migration left public and nothing saved after it', async t => {
  const f = await legacyDatabase(t);
  const texts = [...repaired.map(({stored, secrets}) => ({instructions: stored, secrets})),
    ...referenceWords.map(({expected, secrets}) => ({instructions: expected, secrets})),
    {instructions: 'Старый текст {{secret.legacy-1}}.', secrets: ['склад']}];
  const ids = await earlierRelease(f, texts);
  // Saved after 3409: the API keeps spellings other than the value itself as honest text.
  const edited = ids.at(-1)!;
  await f.pool.query("UPDATE ai_agent_profiles SET instructions='Склад открыт с 9 до 18.',version=version+1 WHERE id=$1", [edited]);
  const add = async (instructions: string, current: Record<string, string>) => {
    const id = await f.profile('Новый', null, null);
    await f.pool.query('UPDATE ai_agent_profiles SET instructions=$2 WHERE id=$1', [id, instructions]);
    await f.vault.put(f.pool, {namespace: 'ai-agents.named-secrets', reference: id}, JSON.stringify({current, retired: []}));
    return id;
  };
  const honest = [
    ['Склад открыт с 9 до 18.', {'legacy-1': 'склад'}],
    ['Сверь поставку, ключ {{secret.depot}}.', {'legacy-1': 'depot', depot: 'own-value-77'}],
    ['Сверь поставку, ключ {{secret.legacy-1}}.', {'legacy-1': 'own-value-77', 'legacy-2': 'legacy'}],
    ['Склад открыт. Год 2026.', {depot: 'склад', legacy: 'год'}],
  ] as const;
  const added: string[] = [];
  for (const [text, current] of honest) added.push(await add(text, current));
  const source = await add('Сверь поставку.', {depot: 'own-value-77'});
  await migrate(f.pool, '3413');
  await f.pool.query(`UPDATE ai_agent_profiles SET context_action='{"url":"https://depot.example/","bearerSecret":"depot"}' WHERE id=$1`, [source]);
  await migrate(f.pool);
  const text = async (id: string) => (await f.read(id)).instructions;
  for (const [index, {name, expected}] of repaired.entries()) {
    assert.equal(await text(ids[index]!), expected, name);
    assert.equal((await f.read(ids[index]!)).enabled, true, name);
  }
  for (const [index, {name, expected}] of referenceWords.entries()) assert.equal(await text(ids[repaired.length + index]!), expected, name);
  assert.equal(await text(edited), 'Склад открыт с 9 до 18.');
  for (const [index, [expected]] of honest.entries()) assert.equal(await text(added[index]!), expected);
  assert.deepEqual((await f.pool.query('SELECT context_action FROM ai_agent_profiles WHERE id=$1', [source])).rows[0].context_action.fields, []);
  const state = () => Promise.all([...ids, ...added].map(f.read));
  const before = await state();
  await f.inTransaction(repairMigratedInstructions);
  assert.deepEqual(await state(), before);
});

for (const path of ['clean database', 'earlier 3409'] as const) {
  test('oversized migrated instructions stay sealed and disable the agent with a warning (' + path + ')', async t => {
    const f = await legacyDatabase(t);
    const secrets = ['777'];
    const exact = 'Сверь поставку. '.repeat(900).slice(0, agentInstructionLimit - '{{secret.legacy-1}}'.length) + '{{secret.legacy-1}}';
    const [id, atLimit] = path === 'clean database'
      ? [await f.profile('Склад', longOriginalText, secrets), await f.profile('Сверка', exact, secrets)]
      : await earlierRelease(f, [{instructions: longReferenceText, secrets}, {instructions: exact, secrets}]);
    const warnings = t.mock.method(console, 'warn', () => undefined);
    assert.ok(longOriginalText.length < agentInstructionLimit);
    assert.ok(longReferenceText.length > agentInstructionLimit);
    await migrate(f.pool);
    const preserved = await f.read(id!);
    assert.equal(preserved.enabled, false);
    assert.equal(preserved.instructions, '…');
    assert.ok(agentProfileInputSchema.shape.instructions.safeParse(preserved.instructions).success);
    assert.equal(preserved.sealed, path === 'clean database' ? longOriginalText : longReferenceText);
    assert.deepEqual(JSON.parse(preserved.secrets!).current, {'legacy-1': secrets[0]});
    const boundary = await f.read(atLimit!);
    assert.deepEqual([boundary.instructions, boundary.enabled, boundary.sealed], [exact, true, null]);
    await migrate(f.pool);
    await f.inTransaction(migrateNamedAgentSecrets);
    await f.inTransaction(repairMigratedInstructions);
    assert.deepEqual(await f.read(id!), preserved);
    const notice = warnings.mock.calls.map(call => call.arguments.join(' ')).filter(line => line.includes(id!));
    assert.equal(notice.length, 1);
    assert.match(notice[0]!, /12000.*encrypted.*disabled/i);
    assert.doesNotMatch(notice[0]!, /Код|рампа|\{\{secret\./);
  });
}

test('a database restored in one transaction keeps every text: its rows no longer tell what 3409 wrote', async t => {
  const f = await legacyDatabase(t);
  const [id] = await earlierRelease(f, [{instructions: 'Склад открыт с 9 до 18.', secrets: ['склад']}]);
  await f.inTransaction(async client => {
    await client.query('UPDATE taskcup_migrations SET applied_at=applied_at');
    await client.query('UPDATE ai_agent_profiles SET enabled=enabled');
  });
  await migrate(f.pool);
  assert.equal((await f.read(id!)).instructions, 'Склад открыт с 9 до 18.');
});

test('legacy instructions that cannot be checked stay sealed, the agent is switched off and a repeated run keeps the manager\'s new text', async t => {
  const f = await legacyDatabase(t);
  const text = 'Отвечай вежливо. Пароль — рампа7781.';
  const id = await f.profile('Склад', text, ['рампа7781']);
  await migrate(f.pool, '3409');
  await f.pool.query(`ALTER TABLE ai_agent_profiles ADD COLUMN instructions text NOT NULL DEFAULT '',ADD COLUMN context_action jsonb`);
  await f.inTransaction(client => migrateNamedAgentSecrets(client, () => null));
  const kept = await f.read(id);
  assert.deepEqual([kept.instructions, kept.enabled, kept.sealed], ['…', false, text]);
  assert.deepEqual(JSON.parse(kept.secrets!).current, {'legacy-1': 'рампа7781'});
  await f.inTransaction(migrateNamedAgentSecrets);
  assert.deepEqual(await f.read(id), kept);
  await f.pool.query("UPDATE ai_agent_profiles SET instructions='Новый текст',enabled=true WHERE id=$1", [id]);
  const edited = await f.read(id);
  await f.inTransaction(migrateNamedAgentSecrets);
  assert.deepEqual(await f.read(id), edited);
});
