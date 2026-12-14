import {Inject, Injectable} from '@nestjs/common';
import type {PoolClient} from 'pg';
import type {Actor, MfaLoginStep, MfaStatus, User} from '@taskcup/shared';
import type {Response} from 'express';
import {AccessService, ApiError, Database, tokenHash, type Transaction} from '../../core';
import {SecretStore} from '../secrets';
import {
  accountProofTransaction, accountSessionProof, checkAccountPassword, finishAccountLogin, lockPasswordAccount,
  rateLimited, requiresMfa, resetBudget, securityPolicy, Sessions, takeBudget, writeSessionCookie, type SessionOptions,
} from '../sessions';
import {profileColumns, requireLiveAccountActor, Users} from '../users';
import {
  accountChallenge, challengeOwner, consumeChallenge, createChallenge, invalidChallenge,
} from './challenges';
import {provisioningUri, recoveryCodes, totpReference, totpSecret, totpStep} from './totp';
import {hasPasskey, passkeyOptions} from './passkey-options';

type Login = Awaited<ReturnType<typeof finishAccountLogin>>;
export type CompletedLogin = {login: Login; user?: User; codes?: string[]};

export async function completeFactorLogin(tx: Transaction, users: Users, userId: string, options: SessionOptions) {
  const login = await finishAccountLogin(tx,userId,{...options,mfa:true});
  if ('step' in login) return {login};
  const {rows:[user]} = await tx.client.query<User>(
    'SELECT '+profileColumns+' FROM users WHERE id=$1',[userId],
  );
  return {login,user:await users.withActions(user!,{id:userId,sessionId:login.session.id,sysadmin:user!.sysadmin})};
}

export function loginResponse(response: Response, {login,user,codes}: CompletedLogin) {
  if ('step' in login) return codes ? {step:'recovery' as const,codes,renewal:login} : login;
  writeSessionCookie(response,login.session);
  return codes ? {step:'recovery' as const,codes,user:user!} : user!;
}

const invalidCode = () => new ApiError(401,'MFA_CODE_INVALID','The verification code is invalid or already used');
const alreadyEnabled = () => new ApiError(409,'MFA_ALREADY_ENABLED','Two-step verification is already enabled');
const notEnabled = () => new ApiError(409,'MFA_NOT_ENABLED','Two-step verification is not enabled');
const secretRef = (userId: string) => totpReference(userId);
function factorChanged(tx: Transaction,userId:string) {
  tx.publish({type:'mfa.security.notice',payload:{userId,kind:'factor-changed'}});
}

export async function resetAccountFactors(tx: Transaction,userId: string) {
  const {client} = tx;
  await client.query('SELECT oauth_withdraw_account($1)',[userId]);
  const totp = await client.query('DELETE FROM mfa_totp WHERE user_id=$1',[userId]);
  const passkeys = await client.query('DELETE FROM mfa_passkeys WHERE user_id=$1',[userId]);
  const pending = await client.query('DELETE FROM mfa_factor_challenges WHERE user_id=$1',[userId]);
  await client.query('DELETE FROM mfa_attempt_budgets WHERE bucket=ANY($1::text[])',[
    ['password','totp','totp-options','profile-options'].map(kind=>kind+':'+userId),
  ]);
  const changed = !!(totp.rowCount || passkeys.rowCount || pending.rowCount);
  if (changed) tx.publish({type:'mfa.security.notice',payload:{userId,kind:'factor-reset'}});
  return changed;
}

export async function verifyFactorSession(client: PoolClient, actor: Actor) {
  const session = await accountSessionProof(client,actor);
  if (!session) return invalidChallenge();
  if (!session.mfa_verified && (await hasPasskey(client,actor.id) ||
      (await client.query('SELECT 1 FROM mfa_totp WHERE user_id=$1',[actor.id])).rowCount))
    return new ApiError(403,'MFA_SESSION_REQUIRED','Sign in with your existing authentication method first');
}

@Injectable()
export class MfaFactors {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(SecretStore) private readonly secrets: SecretStore,
    @Inject(Sessions) private readonly sessions: Sessions,
    @Inject(Users) private readonly users: Users,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  reset(actor: Actor, userId: string) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      // Two administrators can reset each other. Take the account locks in the same order.
      const accounts = await client.query<{id:string}>(`
        SELECT id FROM users WHERE id=ANY($1::uuid[]) AND active AND NOT service_account ORDER BY id FOR UPDATE`,
      [[actor.id,userId]]);
      if (!accounts.rows.some(row=>row.id===actor.id))
        throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
      if (actor.id === userId)
        throw new ApiError(409,'MFA_SELF_RESET','Turn off your own two-step verification in your profile');
      const administrator = await requireLiveAccountActor(client,this.access,actor,'admin.users.manage');
      await this.access.requireAdminVerification(administrator,{client,always:true});
      if (!accounts.rows.some(row=>row.id===userId)) throw new ApiError(404,'NOT_FOUND','Account not found');
      if (await resetAccountFactors(tx,userId)) await this.sessions.revoke(tx,userId);
    });
  }

  async status(userId: string) {
    const {rows:[state]} = await this.db.pool.query<MfaStatus>(`
      SELECT EXISTS(SELECT 1 FROM mfa_totp WHERE user_id=$1) AS "totpEnabled",
        account_requires_mfa($1) AS required,
        (SELECT count(*)::int FROM mfa_recovery_codes WHERE user_id=$1) AS "recoveryRemaining"`,[userId]);
    return state!;
  }

  private async exists(client: PoolClient, userId: string) {
    const {rowCount} = await client.query('SELECT 1 FROM mfa_totp WHERE user_id=$1',[userId]);
    return !!rowCount;
  }

  private async setupSecret(tx: Transaction, userId: string, email: string, opts: {sessionId?: string; remember?: boolean}) {
    const purpose = opts.sessionId ? 'totp-setup' : 'totp-enroll';
    const ticket = await createChallenge(tx,purpose,{userId,...opts});
    const secret = totpSecret();
    await this.secrets.put(tx.client,totpReference(tokenHash(ticket),true),secret);
    return {ticket,secret,uri:provisioningUri(email,secret)};
  }

  // The caller holds the account row after verifying the primary credential.
  async beginPasswordFactor(tx: Transaction, userId: string, options: SessionOptions): Promise<MfaLoginStep|null> {
    const enrolled = await this.exists(tx.client,userId);
    const passkey = await hasPasskey(tx.client,userId);
    if (!enrolled && !passkey && !await requiresMfa(tx.client,userId)) return null;
    if (!await takeBudget(tx.client,{kind:'totp-options',key:userId,limit:30,minutes:5}))
      throw rateLimited();
    if (passkey) return {step:'passkey',canUseTotp:enrolled,...await passkeyOptions(tx,options.remember,userId)};
    if (enrolled) {
      const ticket = await createChallenge(tx,'totp-login',{userId,remember:options.remember});
      return {step:'totp',ticket};
    }
    const {rows:[user]} = await tx.client.query<{email:string}>('SELECT email FROM users WHERE id=$1',[userId]);
    const setup = await this.setupSecret(tx,userId,user!.email,{remember:options.remember});
    return {step:'totp-enroll',...setup};
  }

  setup(actor: Actor, password: string) {
    return accountProofTransaction(this.db,async tx => {
      const account = await checkAccountPassword(tx.client,actor,password);
      if (account instanceof ApiError) return account;
      if (await this.exists(tx.client,actor.id)) return alreadyEnabled();
      const failure = await verifyFactorSession(tx.client,actor);
      if (failure) return failure;
      if (!await takeBudget(tx.client,{kind:'profile-options',key:actor.id,limit:20,minutes:5}))
        return rateLimited();
      return this.setupSecret(tx,actor.id,account.email,{sessionId:actor.sessionId});
    });
  }

  private async replaceCodes(client: PoolClient,userId:string) {
    const codes = recoveryCodes();
    await client.query('DELETE FROM mfa_recovery_codes WHERE user_id=$1',[userId]);
    await client.query(`
      INSERT INTO mfa_recovery_codes(user_id,code_hash)
      SELECT $1,hash FROM unnest($2::text[]) AS hash`,[userId,codes.map(tokenHash)]);
    return codes;
  }

  private async activate(tx: Transaction,userId: string,ticket: string,code: string,keepId?:string) {
    if (await this.exists(tx.client,userId)) return alreadyEnabled();
    const secret = await this.secrets.read(tx.client,totpReference(tokenHash(ticket),true));
    if (!secret) return invalidChallenge();
    const step = totpStep(secret,code);
    if (step === undefined) return invalidCode();
    await tx.client.query('INSERT INTO mfa_totp(user_id,last_step) VALUES($1,$2)',[userId,step]);
    await this.secrets.put(tx.client,secretRef(userId),secret);
    await consumeChallenge(tx.client,ticket);
    const codes = await this.replaceCodes(tx.client,userId);
    if (keepId) await tx.client.query('UPDATE sessions SET mfa_verified=true WHERE id=$1',[keepId]);
    await this.sessions.revoke(tx,userId,keepId);
    factorChanged(tx,userId);
    return {codes};
  }

  async enable(actor: Actor,ticket: string,code: string) {
    return accountProofTransaction(this.db,async tx => {
      const {client} = tx;
      if (!await lockPasswordAccount(client,actor.id)) return invalidChallenge();
      const failure = await verifyFactorSession(client,actor);
      if (failure) return failure;
      const challenge = await accountChallenge(client,actor.id,actor.sessionId,ticket,['totp-setup']);
      if (!challenge) return invalidChallenge();
      if (!await takeBudget(client,{kind:'totp',key:actor.id,limit:5,minutes:10})) return rateLimited();
      const enabled = await this.activate(tx,actor.id,ticket,code,actor.sessionId);
      if (!(enabled instanceof ApiError)) await resetBudget(client,'totp',actor.id);
      return enabled;
    });
  }

  private async verifyCode(client: PoolClient,userId: string,code:string) {
    if (/^[0-9]{6}$/.test(code)) {
      const {rows:[factor]} = await client.query<{last_step:string}>('SELECT last_step FROM mfa_totp WHERE user_id=$1',[userId]);
      if (!factor) return false;
      const secret = await this.secrets.read(client,secretRef(userId));
      const step = secret && totpStep(secret,code,Number(factor.last_step));
      if (typeof step !== 'number') return false;
      await client.query('UPDATE mfa_totp SET last_step=$2 WHERE user_id=$1',[userId,step]);
      return true;
    }
    const {rowCount} = await client.query(
      'DELETE FROM mfa_recovery_codes WHERE user_id=$1 AND code_hash=$2',[userId,tokenHash(code.toLowerCase())],
    );
    return !!rowCount;
  }

  complete(ticket:string,code:string,options:SessionOptions,ipLimit:ApiError|undefined) {
    return accountProofTransaction(this.db,async tx => {
      const {client} = tx;
      const purposes = ['totp-login','totp-enroll','passkey-password'] as const;
      const userId = await challengeOwner(client,ticket,[...purposes]);
      if (!userId) return invalidChallenge();
      const account=await lockPasswordAccount(client,userId);
      if (!account) return invalidChallenge();
      const challenge = await accountChallenge(client,userId,null,ticket,[...purposes]);
      if (!challenge) return invalidChallenge();
      if (challenge.purpose==='passkey-password' && !await this.exists(client,userId)) return invalidChallenge();
      if (!await takeBudget(client,{kind:'totp',key:userId,limit:5,minutes:10})) return rateLimited();
      let codes: string[]|undefined;
      if (challenge.purpose==='totp-enroll') {
        await securityPolicy(client,true);
        if (await hasPasskey(client,userId) || !await requiresMfa(client,userId)) return invalidChallenge();
        const enrolled = await this.activate(tx,userId,ticket,code);
        if (enrolled instanceof ApiError) return enrolled;
        codes = enrolled.codes;
      } else {
        if (!await this.verifyCode(client,userId,code)) return invalidCode();
        await consumeChallenge(client,ticket);
      }
      if (ipLimit && !account.sysadmin) throw ipLimit;
      await resetBudget(client,'totp',userId);
      const result = await completeFactorLogin(tx,this.users,userId,{...options,remember:challenge.remember,federatedProviderId:challenge.sso_provider_id ?? undefined,
        directory:challenge.directory_source_id && challenge.directory_revision
          ? {sourceId:challenge.directory_source_id,revision:challenge.directory_revision} : undefined});
      return {...result,codes};
    });
  }

  change(auth: Actor,password: string,code: string,disable: boolean) {
    return accountProofTransaction(this.db,async tx => {
      const {client} = tx;
      const account = await checkAccountPassword(client,auth,password);
      if (account instanceof ApiError) return account;
      if (disable && await requiresMfa(client,auth.id))
        return new ApiError(409,'MFA_REQUIRED','Your authentication policy requires two-step verification');
      if (!await this.exists(client,auth.id)) return notEnabled();
      if (!await takeBudget(client,{kind:'totp',key:auth.id,limit:5,minutes:10})) return rateLimited();
      if (!await this.verifyCode(client,auth.id,code)) return invalidCode();
      await resetBudget(client,'totp',auth.id);
      factorChanged(tx,auth.id);
      if (disable) {
        await client.query('DELETE FROM mfa_totp WHERE user_id=$1',[auth.id]);
        if (!await hasPasskey(client,auth.id))
          await client.query('UPDATE sessions SET mfa_verified=false WHERE id=$1',[auth.sessionId]);
        await this.sessions.revoke(tx,auth.id,auth.sessionId);
        return;
      }
      return {codes:await this.replaceCodes(client,auth.id)};
    });
  }
}
