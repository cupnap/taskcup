import {Inject, Injectable} from '@nestjs/common';
import {
  generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type AuthenticatorTransportFuture, type COSEAlgorithmIdentifier,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type {AccountPasskey, Actor, Page} from '@taskcup/shared';
import {ApiError, Database} from '../../core';
import {loginAddressHash} from '../../core/login-admission';
import {byName, queryPage} from '../../core/pagination';
import {
  accountProofTransaction, checkAccountPassword, lockPasswordAccount, rateLimited, requiresMfa, Sessions, takeBudget,
  type SessionOptions,
} from '../sessions';
import {Users} from '../users';
import {
  accountChallenge, challengeOwner, consumeChallenge, createChallenge, invalidChallenge, takeAnonymousPasskeyChallenge,
} from './challenges';
import {completeFactorLogin, verifyFactorSession} from './factors';
import {passkeyOptions, relyingParty} from './passkey-options';

type PageInput = {limit: number; cursor?: string};
type Passkey = {
  credential_id: string;
  public_key: Buffer;
  signature_counter: string;
  transports: AuthenticatorTransportFuture[]|null;
};
const invalid = () => new ApiError(401,'PASSKEY_INVALID','The security key could not be verified');
const missing = () => new ApiError(404,'NOT_FOUND','Security key not found');
const keyLimit = 20;
const keyColumns = 'id,name,created_at AS "createdAt",last_used_at AS "lastUsedAt"';
const algorithmIDs: COSEAlgorithmIdentifier[] = [-7,-257];
const authenticatorId = (userId: string) => Buffer.from(userId,'utf8');

@Injectable()
export class AccountPasskeys {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(Users) private readonly users: Users,
    @Inject(Sessions) private readonly sessions: Sessions,
  ) {}

  list(userId: string,page: PageInput): Promise<Page<AccountPasskey>> {
    return queryPage<AccountPasskey>(this.db,{
      sql:'SELECT '+keyColumns+' FROM mfa_passkeys WHERE user_id=$1',values:[userId],
    },page,byName);
  }

  registrationOptions(actor: Actor,name: string,password:string) {
    return accountProofTransaction(this.db,async tx => {
      const account = await checkAccountPassword(tx.client,actor,password);
      if (account instanceof ApiError) return account;
      const failure = await verifyFactorSession(tx.client,actor);
      if (failure) return failure;
      const {rows} = await tx.client.query<Pick<Passkey,'credential_id'|'transports'>>(
        'SELECT credential_id,transports FROM mfa_passkeys WHERE user_id=$1',[actor.id],
      );
      if (rows.length>=keyLimit) return new ApiError(409,'PASSKEY_LIMIT','Maximum number of security keys reached');
      if (!await takeBudget(tx.client,{kind:'profile-options',key:actor.id,limit:20,minutes:5}))
        return rateLimited();
      const options = await generateRegistrationOptions({
        rpName:'Taskcup',rpID:relyingParty().expectedRPID,
        userName:account.email,userDisplayName:account.name,userID:authenticatorId(actor.id),
        attestationType:'none',supportedAlgorithmIDs:algorithmIDs,
        authenticatorSelection:{residentKey:'required',requireResidentKey:true,userVerification:'required'},
        excludeCredentials:rows.map(row => ({id:row.credential_id,transports:row.transports ?? undefined})),
      });
      const ticket = await createChallenge(tx,'passkey-register',{
        userId:actor.id,sessionId:actor.sessionId,challenge:options.challenge,name,
      });
      return {ticket,options};
    });
  }

  register(actor: Actor,ticket: string,response: RegistrationResponseJSON) {
    return accountProofTransaction(this.db,async tx => {
      const {client} = tx;
      if (!await lockPasswordAccount(client,actor.id)) return invalidChallenge();
      const failure = await verifyFactorSession(client,actor);
      if (failure) return failure;
      const challenge = await accountChallenge(client,actor.id,actor.sessionId,ticket,['passkey-register']);
      if (!challenge?.challenge || !challenge.passkey_name) return invalidChallenge();
      await consumeChallenge(client,ticket);
      const verification = await verifyRegistrationResponse({
        ...relyingParty(),expectedChallenge:challenge.challenge,response,requireUserVerification:true,
        supportedAlgorithmIDs:algorithmIDs,
      }).catch(() => null);
      if (!verification?.verified) return invalid();
      const {credential} = verification.registrationInfo;
      const {rows:[count]} = await client.query<{count:number}>(
        'SELECT count(*)::int AS count FROM mfa_passkeys WHERE user_id=$1',[actor.id],
      );
      if (count!.count>=keyLimit) return new ApiError(409,'PASSKEY_LIMIT','Maximum number of security keys reached');
      const {rows:[key]} = await client.query<AccountPasskey>(`
        INSERT INTO mfa_passkeys(user_id,credential_id,public_key,signature_counter,transports,name)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(credential_id) DO NOTHING RETURNING `+keyColumns,
      [actor.id,credential.id,Buffer.from(credential.publicKey),credential.counter,credential.transports ?? null,challenge.passkey_name]);
      if (!key) return new ApiError(409,'PASSKEY_ALREADY_REGISTERED','This security key is already registered');
      if (count!.count===0) {
        await client.query('UPDATE sessions SET mfa_verified=true WHERE id=$1',[actor.sessionId]);
        await this.sessions.revoke(tx,actor.id,actor.sessionId);
      }
      tx.publish({type:'mfa.security.notice',payload:{userId:actor.id,kind:'factor-changed'}});
      return key;
    });
  }

  remove(actor: Actor,id: string,password:string) {
    return accountProofTransaction(this.db,async tx => {
      const account = await checkAccountPassword(tx.client,actor,password);
      if (account instanceof ApiError) return account;
      const failure = await verifyFactorSession(tx.client,actor);
      if (failure) return failure;
      const {rows:[state]} = await tx.client.query<{removable:boolean}>(`
        SELECT EXISTS(SELECT 1 FROM mfa_passkeys WHERE user_id=$1 AND id<>$2)
          OR EXISTS(SELECT 1 FROM mfa_totp WHERE user_id=$1) AS removable
        FROM mfa_passkeys WHERE id=$2 AND user_id=$1`,[actor.id,id]);
      if (!state) return missing();
      if (!state.removable && await requiresMfa(tx.client,actor.id))
        return new ApiError(409,'MFA_REQUIRED','Your authentication policy requires two-step verification');
      const {rows:[key]} = await tx.client.query<{id:string}>(
        'DELETE FROM mfa_passkeys WHERE id=$1 AND user_id=$2 RETURNING id',[id,actor.id],
      );
      if (!state.removable) await tx.client.query('UPDATE sessions SET mfa_verified=false WHERE id=$1',[actor.sessionId]);
      await this.sessions.revoke(tx,actor.id,actor.sessionId);
      tx.publish({type:'mfa.security.notice',payload:{userId:actor.id,kind:'factor-changed'}});
      return key;
    });
  }

  authenticationOptions(remember: boolean|undefined,ip:string) {
    return accountProofTransaction(this.db,async tx => {
      if (!await takeBudget(tx.client,{kind:'passkey-options',key:loginAddressHash(ip),limit:60,minutes:5}))
        return rateLimited();
      return passkeyOptions(tx,remember);
    });
  }

  authenticate(ticket: string,response: AuthenticationResponseJSON,options: SessionOptions,ipLimit:ApiError|undefined) {
    return accountProofTransaction(this.db,async tx => {
      const {client} = tx;
      const anonymous = await takeAnonymousPasskeyChallenge(client,ticket);
      const boundUser = anonymous ? undefined : await challengeOwner(client,ticket,['passkey-password']);
      if (!anonymous && !boundUser) return invalidChallenge();
      const {rows:[owner]} = await client.query<{user_id:string}>(
        'SELECT user_id FROM mfa_passkeys WHERE credential_id=$1',[response.id],
      );
      const userId = boundUser ?? owner?.user_id;
      if (!userId) return invalid();
      const account=await lockPasswordAccount(client,userId);
      if (!account) return invalid();
      const challenge = boundUser ? await accountChallenge(client,userId,null,ticket,['passkey-password']) : anonymous;
      if (!challenge?.challenge) return invalidChallenge();
      if (boundUser) await consumeChallenge(client,ticket);
      const userHandle = response.response.userHandle;
      if (owner?.user_id !== userId || ((!boundUser || userHandle) && userHandle !== authenticatorId(userId).toString('base64url')))
        return invalid();
      // Re-read the credential after taking the account lock. A concurrent
      // removal or legacy password reset must finish before this sign-in.
      const {rows:[key]} = await client.query<Passkey>(
        'SELECT credential_id,public_key,signature_counter,transports FROM mfa_passkeys WHERE credential_id=$1 AND user_id=$2',
        [response.id,userId],
      );
      if (!key) return invalid();
      const verified = await verifyAuthenticationResponse({
        ...relyingParty(),expectedChallenge:challenge.challenge,response,requireUserVerification:true,
        credential:{
          id:key.credential_id,publicKey:new Uint8Array(key.public_key),
          counter:Number(key.signature_counter),transports:key.transports ?? undefined,
        },
      }).catch(() => null);
      if (!verified?.verified) return invalid();
      if (ipLimit && !account.sysadmin) throw ipLimit;
      await client.query(`
        UPDATE mfa_passkeys SET signature_counter=$3,last_used_at=clock_timestamp()
        WHERE credential_id=$1 AND user_id=$2`,[response.id,userId,verified.authenticationInfo.newCounter]);
      return completeFactorLogin(tx,this.users,userId,{...options,remember:challenge.remember,federatedProviderId:challenge.sso_provider_id ?? undefined,
        directory:challenge.directory_source_id && challenge.directory_revision
          ? {sourceId:challenge.directory_source_id,revision:challenge.directory_revision} : undefined});
    });
  }
}
