import {projectKeyExpression, type ProjectKeyPolicy} from '@taskcup/shared';
import {type PoolClient} from 'pg';
import {ApiError} from './errors';
import {regexFailure, withRegexStatementDeadline, type RegexPredicate} from './safe-regex';

const projectKeyTimeoutMs = 250;

// This runs on a transaction client so PostgreSQL cancels the expression
// itself and rolls back the local setting on failure.
export async function evaluateProjectKeyPolicy<T>(client: PoolClient, evaluate: (matches: RegexPredicate) => Promise<T>) {
  try {
    return await withRegexStatementDeadline(client, evaluate, projectKeyTimeoutMs);
  } catch (error) {
    const failure = regexFailure(error);
    if (failure === 'invalid')
      throw new ApiError(400,'INVALID_INPUT','Invalid project key expression');
    if (failure === 'timeout')
      throw new ApiError(503,'PROJECT_KEY_POLICY_TIMEOUT','Project key policy evaluation timed out');
    throw error;
  }
}

export function fullProjectKeyExpression(policy: ProjectKeyPolicy) {
  return '^(?:' + projectKeyExpression(policy) + ')$';
}

export async function projectKeyMatches(client: PoolClient, policy: ProjectKeyPolicy, key: string) {
  if (key.length > policy.projectKeyMaxLength) return false;
  return evaluateProjectKeyPolicy(client, async matches => {
    const {rows:[row]} = await client.query<{matches:boolean}>(
      `SELECT ${matches('$1::text COLLATE "C"', '$2')} AS matches`,[key,fullProjectKeyExpression(policy)]);
    return row!.matches;
  });
}

export async function assertProjectKeyPolicy(client: PoolClient, policy: ProjectKeyPolicy) {
  // Compile the unwrapped expression too, so unmatched groups cannot
  // consume the parentheses that enforce a full-key match.
  await evaluateProjectKeyPolicy(client, matches => client.query(`
      SELECT ${matches(`''::text COLLATE "C"`, '$1')}, ${matches(`''::text COLLATE "C"`, '$2')}
    `,[projectKeyExpression(policy),fullProjectKeyExpression(policy)]));
}
