import {DatabaseError, type PoolClient} from 'pg';

type Connection = Pick<PoolClient, 'query'>;
export type RegexInput = readonly [text: string, pattern: string];
export type RegexResult = boolean | 'invalid' | 'timeout';

const defaultTimeoutMs = 150;

const regexPredicate = (input: string, pattern: string) => `pg_catalog.regexp_like(${input},${pattern})`;
export type RegexPredicate = typeof regexPredicate;

const statementDeadlineSql = `SELECT set_config('statement_timeout',
  least(nullif(setting::int,0),${defaultTimeoutMs})::text,true) FROM pg_settings WHERE name='statement_timeout'`;

export async function withRegexStatementDeadline<T>(client: Connection, evaluate: (predicate: RegexPredicate) => Promise<T>, timeoutMs = defaultTimeoutMs) {
  const {rows: [timeout]} = await client.query<{previous: string}>(`
    SELECT setting AS previous,
      set_config('statement_timeout',least(nullif(setting::int,0),$1::int)::text,true)
    FROM pg_settings WHERE name='statement_timeout'`, [timeoutMs]);
  const result = await evaluate(regexPredicate);
  await client.query("SELECT set_config('statement_timeout',$1,true)", [timeout!.previous]);
  return result;
}

export function regexFailure(error: unknown) {
  if (error instanceof DatabaseError) {
    if (error.code === '2201B' || error.code === '54000') return 'invalid';
    if (error.code === '57014') return 'timeout';
  }
}

export async function matchRegexGroups(client: Connection, text: string, pattern: string) {
  return withRegexStatementDeadline(client, async () => {
    const {rows: [result]} = await client.query<{match: string[] | null}>(
      'SELECT pg_catalog.regexp_match($1,$2) AS match', [text, pattern]);
    return result!.match;
  });
}

const needsRegex = new Error('Evaluate workflow regular expressions outside the write transaction');
const runs = new WeakMap<Connection, TransactionRegexChecks>();

// The write attempt validates the exact inputs it saw. A miss aborts that attempt
// before PostgreSQL evaluates the pattern in a separate, read-only transaction.
export class TransactionRegexChecks {
  private readonly results = new Map<string, RegexResult>();
  private pending: RegexInput[] = [];

  get hasResults() {
    return this.results.size > 0;
  }

  bind(client: Connection) {
    runs.set(client, this);
  }

  unbind(client: Connection) {
    runs.delete(client);
  }

  check(inputs: readonly RegexInput[]) {
    this.assertComplete();
    this.pending = inputs.filter(input => !this.results.has(JSON.stringify(input)));
    if (this.pending.length) throw needsRegex;
    return inputs.map(input => this.results.get(JSON.stringify(input))!);
  }

  assertComplete() {
    if (this.pending.length) throw needsRegex;
  }

  async evaluate(client: Connection) {
    const pending = this.pending;
    this.pending = [];
    await client.query(`BEGIN READ ONLY; ${statementDeadlineSql}`);
    try {
      await this.match(client, pending);
    } finally {
      await client.query('ROLLBACK');
    }
  }

  // The caller must not yet hold row or advisory locks in this transaction.
  async prefetch(client: Connection, inputs: readonly RegexInput[]) {
    const missing = inputs.filter(input => !this.results.has(JSON.stringify(input)));
    if (!missing.length) return;
    await client.query(`SAVEPOINT workflow_regex; ${statementDeadlineSql}`);
    try {
      await this.match(client, missing);
    } finally {
      await client.query('ROLLBACK TO SAVEPOINT workflow_regex; RELEASE SAVEPOINT workflow_regex');
    }
  }

  private async match(client: Connection, checks: readonly RegexInput[]) {
    const inputs = [...new Map(checks.map(input => [JSON.stringify(input), input])).entries()];
    try {
      const {rows} = await client.query<{matches: boolean}>(
        `SELECT ${regexPredicate('input', 'patt')} AS matches
         FROM unnest($1::text[],$2::text[]) WITH ORDINALITY AS patterns(input,patt,pos) ORDER BY pos`,
        [inputs.map(([, [value]]) => value), inputs.map(([, [, pattern]]) => pattern)]);
      inputs.forEach(([key], index) => this.results.set(key, rows[index]!.matches));
    } catch (error) {
      const failure = regexFailure(error);
      if (!failure) throw error;
      for (const [key] of inputs) this.results.set(key, failure);
    }
  }
}

export const isPendingRegexCheck = (error: unknown) => error === needsRegex;

export function shouldPrefetchRegex(client: Connection) {
  return runs.get(client)?.hasResults === false;
}

export async function prefetchTransactionRegex(client: Connection, inputs: readonly RegexInput[]) {
  const run = runs.get(client);
  if (!run) throw new Error('Workflow regex requires a managed transaction');
  await run.prefetch(client, inputs);
}

export function checkTransactionRegex(client: Connection, inputs: readonly RegexInput[]) {
  if (!inputs.length) return [];
  const run = runs.get(client);
  if (!run) throw new Error('Workflow regex requires a managed transaction');
  return run.check(inputs);
}
