import type {PoolClient} from 'pg';
import type {SecurityPolicy} from '@taskcup/shared';

type Connection = Pick<PoolClient, 'query'>;

const policyColumns = `password_min_length AS "passwordMinLength",password_min_score AS "passwordMinScore",
  password_history AS "passwordHistory",password_max_age_days AS "passwordMaxAgeDays",
  session_hours AS "sessionHours",idle_minutes AS "idleMinutes",remember_days AS "rememberDays",
  captcha_after AS "captchaAfter",admin_reauth_minutes AS "adminReauthMinutes",token_verification AS "tokenVerification",
  ARRAY(SELECT group_id FROM account_security_mfa_groups ORDER BY group_id) AS "requireMfaGroupIds"`;

export async function securityPolicy(client: Connection, lock = false) {
  const {rows: [policy]} = await client.query<SecurityPolicy>(
    'SELECT ' + policyColumns + ' FROM account_security_policy' + (lock ? ' CROSS JOIN policy_settings FOR SHARE' : ''),
  );
  if (!policy) throw Error('Account security policy is missing');
  return policy;
}

export async function requiresMfa(client: Connection, userId: string) {
  const {rows: [row]} = await client.query<{required: boolean}>(
    'SELECT account_requires_mfa($1) AS required', [userId],
  );
  return row!.required;
}
