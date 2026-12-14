import {Inject,Injectable} from '@nestjs/common';
import {createHash,createPublicKey,generateKeyPair,randomUUID,sign} from 'node:crypto';
import {promisify} from 'node:util';
import type {PoolClient} from 'pg';
import {Database} from '../../core';
import {SecretStore} from '../secrets';
import {issuer} from './store';

export async function identityClaims(client:Pick<PoolClient,'query'>,userId:string,scopes:string[]) {
  const {rows:[user]}=await client.query<{name:string;email:string|null}>(`SELECT u.name,m.email
    FROM users u LEFT JOIN mail_verified_addresses m ON m.user_id=u.id AND m.email=u.email AND $2::boolean
    WHERE u.id=$1 AND u.active`,[userId,scopes.includes('email')]);
  if (!user) return;
  return {sub:userId,...(scopes.includes('profile') && {name:user.name}),
    ...(user.email!==null && {email:user.email,email_verified:true})};
}

const generate=promisify(generateKeyPair);
const legacyReference='oidc-signing-rs256';
const secretRef=(reference:string)=>({namespace:'oauth',reference});
const encode=(value:unknown)=>Buffer.from(JSON.stringify(value)).toString('base64url');
export const idTokenLifetimeSeconds=300;

async function keyLock(client:PoolClient) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('taskcup.oauth.oidc-key',0))");
}

@Injectable()
export class OidcKeys {
  constructor(@Inject(SecretStore) private readonly secrets:SecretStore,@Inject(Database) private readonly db:Database) {}

  private async publishKey(client:PoolClient,reference:string,legacyPem:string|null) {
    let pem=legacyPem;
    if (!pem) {
      const {privateKey}=await generate('rsa',{modulusLength:2048});
      pem=privateKey.export({type:'pkcs8',format:'pem'}).toString();
      await this.secrets.put(client,secretRef(reference),pem);
    }
    const {e,n}=createPublicKey(pem).export({format:'jwk'});
    const kid=createHash('sha256').update(JSON.stringify({e,kty:'RSA',n})).digest('base64url');
    const jwk={kty:'RSA',n,e,use:'sig',alg:'RS256',kid};
    // Bind both ends of the handover to exactly the same database timestamp.
    // Schedule after key generation so the whole prepublication period is available.
    const result=await client.query<{kid:string;sign_from:Date}>(`WITH boundary AS (
      UPDATE oauth_oidc_keys SET sign_until=statement_timestamp()+interval '1 hour'
      WHERE sign_until IS NULL RETURNING sign_until)
      INSERT INTO oauth_oidc_keys(kid,reference,public_jwk,sign_from)
      VALUES($1,$2,$3,coalesce((SELECT sign_until FROM boundary),'-infinity'::timestamptz))
      RETURNING kid,sign_from`,[kid,reference,jwk]);
    return result.rows[0]!;
  }

  private async hasKeys(client:PoolClient) {
    return !!(await client.query('SELECT 1 FROM oauth_oidc_keys LIMIT 1')).rowCount;
  }

  private async initialize(client:PoolClient) {
    if (await this.hasKeys(client)) return;
    await keyLock(client);
    if (await this.hasKeys(client)) return;
    const legacy=await this.secrets.read(client,secretRef(legacyReference));
    await this.publishKey(client,legacyReference,legacy);
  }

  rotate() {
    return this.db.transaction(async ({client})=>{
      await keyLock(client);
      await this.initialize(client);
      const {rows:[pending]}=await client.query<{kid:string;sign_from:Date}>(`SELECT kid,sign_from FROM oauth_oidc_keys
        WHERE sign_from>statement_timestamp() AND sign_until IS NULL`);
      return pending??await this.publishKey(client,'oidc-signing-'+randomUUID(),null);
    });
  }

  jwks() {
    return this.db.transaction(async ({client})=>{
      await this.initialize(client);
      const {rows}=await client.query<{public_jwk:{kty:'RSA';kid:string;n:string;e:string;use:'sig';alg:'RS256'}}>(
        `SELECT public_jwk FROM oauth_oidc_keys WHERE sign_until IS NULL
          OR sign_until + $1 * interval '1 second'>statement_timestamp() ORDER BY sign_from`,[idTokenLifetimeSeconds]);
      return {keys:rows.map(row=>row.public_jwk)};
    });
  }

  async idToken(client:PoolClient,input:{userId:string;clientId:string;nonce:string|null;authTime:Date;scopes:string[]}) {
    await this.initialize(client);
    // Use one clock for signer selection, issuance and expiry, including requests that cross the handover.
    const {rows:[key]}=await client.query<{kid:string;reference:string;iat:number}>(`SELECT kid,reference,
      floor(extract(epoch FROM statement_timestamp()))::float8 AS iat FROM oauth_oidc_keys
      WHERE sign_from<=statement_timestamp() AND (sign_until IS NULL OR sign_until>statement_timestamp()) FOR SHARE`);
    if (!key) throw Error('Active OIDC signing key is missing');
    const privateKey=await this.secrets.read(client,secretRef(key.reference));
    if (!privateKey) throw Error('OIDC signing material is missing');
    const claims=await identityClaims(client,input.userId,input.scopes);
    if (!claims) throw Error('Missing identity in live OAuth grant');
    const body={...claims,iss:issuer(),aud:input.clientId,iat:key.iat,exp:key.iat+idTokenLifetimeSeconds,
      auth_time:Math.floor(input.authTime.getTime()/1000),...(input.nonce!==null && {nonce:input.nonce})};
    const message=encode({alg:'RS256',kid:key.kid,typ:'JWT'})+'.'+encode(body);
    return message+'.'+sign('RSA-SHA256',Buffer.from(message),privateKey).toString('base64url');
  }
}
