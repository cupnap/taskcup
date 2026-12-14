import type {Actor} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {setTimeout as delay} from 'node:timers/promises';
import type {Database} from './database';
import {ApiError} from './errors';

// Recheck after locking the resource that the caller intends to change.
export async function requireLiveMutationToken(client: Pick<PoolClient,'query'>, actor: Actor, projectId?: string) {
  const token = actor.token;
  if (!token) return;
  if (token.oauthClientId) {
    return requireLiveOAuthToken(client, token.id, actor.id, projectId);
  }
  const {rowCount} = await client.query(
    `SELECT t.id FROM api_tokens t JOIN users u ON u.id=t.owner_id AND u.active
     LEFT JOIN plugin_installations p ON p.id=$3 AND p.account_id=u.id
     WHERE t.id=$1 AND t.revoked_at IS NULL AND t.expires_at>statement_timestamp()
       AND CASE WHEN $3::uuid IS NULL THEN t.owner_id=$2 AND (u.service_account OR sso_personal_tokens_allowed(u.id)) ELSE
         p.enabled AND plugin_credential_matches(p,t.id)
         AND ($4::uuid IS NULL OR p.project_ids IS NULL OR $4=ANY(p.project_ids))
         AND ($4::uuid IS NULL OR $4 NOT IN (SELECT policy_app_blocked(p))) END
     FOR SHARE OF t`,
    [token.id, actor.id, token.pluginInstallationId ?? null, projectId ?? null],
  );
  if (!rowCount) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in required');
}

export async function requireLiveOAuthToken(client: Pick<PoolClient,'query'>, tokenId: string, userId: string, projectId?: string) {
  const {rowCount} = await client.query(`SELECT id FROM oauth_live_access a WHERE id=$1 AND user_id=$2
    AND ($3::uuid IS NULL OR $3 NOT IN (SELECT oauth_blocked_projects(a.client_id))) FOR SHARE OF a`,
  [tokenId,userId,projectId ?? null]);
  if (!rowCount) throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
}

export function positiveSetting(name: string, fallback: number) {
  const n = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(n) || n < 1 || n > 2147483647) throw Error('Invalid ' + name);
  return n;
}

type Lease = {remaining:number; unleased:number; reset:number; exhausted:boolean; loading?:Promise<void>; cleanup?:NodeJS.Timeout};
type Admission = {waited:boolean;capacity:number;remaining:number} & ({retryAfter?:undefined}|{retryAfter:number;reset:Date});

export class TokenAdmission {
  private readonly limit = positiveSetting('TOKEN_RATE_LIMIT',120);
  private readonly window = positiveSetting('TOKEN_RATE_WINDOW_MS',60000);
  private readonly wait = positiveSetting('TOKEN_RATE_WAIT_MS',1000);
  private readonly chunk = Math.min(this.limit,Math.max(2,Math.min(8,Math.floor(this.limit/8))));
  private readonly tokens = new Map<string,Lease>();

  constructor(private readonly db: Pick<Database,'pool'>) {}

  async acquire(id: string, installationId?: string, grantId?:string): Promise<Admission> {
    const budgetKey = grantId ? 'oauth/'+grantId : installationId ? 'plugin/' + installationId : id;
    const deadline = performance.now()+this.wait;
    let waited = false;
    for (;;) {
      const now = performance.now();
      let lease = this.tokens.get(budgetKey);
      if (!lease) {
        lease = {remaining:0,unleased:0,reset:0,exhausted:false};
        this.tokens.set(budgetKey,lease);
      }
      if (lease.reset > now && lease.remaining > 0) {
        lease.remaining--;
        return {waited,capacity:this.limit,remaining:lease.remaining+lease.unleased};
      }
      if (waited && now >= deadline && lease.reset > now)
        return {waited,capacity:this.limit,remaining:0,reset:new Date(Date.now()+lease.reset-now),
          retryAfter:Math.max(1,Math.ceil((lease.reset-now)/1000))};
      if (lease.reset > now && lease.exhausted) {
        waited = true;
        await delay(Math.ceil(Math.min(lease.reset,deadline)-now));
        continue;
      }
      if (!lease.loading) {
        const current = lease;
        current.loading = this.reserve(id,current,budgetKey,installationId,grantId).finally(() => {
          delete current.loading;
          if (!current.reset && this.tokens.get(budgetKey)===current) this.tokens.delete(budgetKey);
        });
      } else {
        waited = true;
      }
      await lease.loading;
    }
  }

  private async reserve(id: string, lease: Lease, budgetKey: string, installationId?: string, grantId?:string) {
    const now = performance.now();
    const table = grantId ? 'oauth_request_budgets' : installationId ? 'plugin_request_budgets' : 'api_token_budgets';
    const column = grantId ? 'grant_id' : installationId ? 'installation_id' : 'token_id';
    const source = grantId ? 'SELECT grant_id AS id FROM oauth_live_access WHERE id=$1 AND grant_id=$5' : installationId
      ? `SELECT p.id FROM plugin_installations p JOIN api_tokens t ON t.owner_id=p.account_id JOIN users u ON u.id=p.account_id
         WHERE p.id=$5 AND t.id=$1 AND plugin_credential_matches(p,t.id) AND p.enabled AND u.active AND t.revoked_at IS NULL AND t.expires_at>statement_timestamp()`
      : 'SELECT id FROM api_tokens WHERE id=$1 AND revoked_at IS NULL AND expires_at>statement_timestamp()';
    const values = [id,this.chunk,this.window,this.limit,...(grantId || installationId ? [grantId ?? installationId] : [])];
    const {rows:[row]} = await this.db.pool.query<{remaining_ms:number; spent:number; leased:number}>(
      `INSERT INTO ${table} AS b (${column},reset_at,spent,leased)
       SELECT id,statement_timestamp()+$3*interval '1 millisecond',$2,$2 FROM (${source}) budgets
       ON CONFLICT(${column}) DO UPDATE SET
         reset_at=CASE WHEN b.reset_at<=statement_timestamp() THEN excluded.reset_at ELSE b.reset_at END,
         spent=CASE WHEN b.reset_at<=statement_timestamp() THEN $2 ELSE b.spent+least($4::int-b.spent,$2) END,
         leased=CASE WHEN b.reset_at<=statement_timestamp() THEN $2 ELSE greatest(0,least($2,$4-b.spent)) END
       RETURNING leased,spent,ceil(extract(epoch FROM reset_at-statement_timestamp())*1000)::int AS remaining_ms`,
      values,
    ).catch((error:unknown) => {
      if (typeof error==='object' && error!==null && 'code' in error && error.code==='23503')
        throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
      throw error;
    });
    if (!row) throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
    lease.remaining = row.leased;
    lease.unleased = Math.max(0,this.limit-row.spent);
    lease.exhausted = row.spent >= this.limit;
    lease.reset = now+row.remaining_ms;
    clearTimeout(lease.cleanup);
    lease.cleanup = setTimeout(() => {
      if (!lease.loading && this.tokens.get(budgetKey)===lease) this.tokens.delete(budgetKey);
    },row.remaining_ms+1000);
    lease.cleanup.unref();
  }
}
