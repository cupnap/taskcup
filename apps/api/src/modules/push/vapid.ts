import {createHash,sign} from 'node:crypto';
import type {PoolClient} from 'pg';
import type {Database} from '../../core';
import type {SecretReference,SecretStore} from '../secrets';
import type {PushKeys} from './keys';

type SiteKeys = Awaited<ReturnType<PushKeys['get']>>;
type Token = {authorization:string; expiresAt:Date};
const json = (value:unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const fresh = (expiresAt:Date|undefined) => !!expiresAt && expiresAt.getTime()>Date.now()+15*60_000;
const cacheSize = 64;

export class VapidAuthorization {
  private readonly local = new Map<string,Token>();

  constructor(private readonly db:Database,private readonly secrets:SecretStore) {}

  async get(endpoint:string,keys:SiteKeys) {
    const audience = new URL(endpoint).origin;
    const origin = URL.parse(process.env.APP_ORIGIN??'');
    const subject = origin?.protocol==='https:' && origin.hostname!=='localhost' ? origin.origin : '';
    const reference = createHash('sha256').update(JSON.stringify([keys.publicKey,audience,subject])).digest('hex');
    const cached = this.local.get(reference);
    if (cached && fresh(cached.expiresAt)) return cached.authorization;
    const ref = {namespace:'push-vapid-token',reference};
    // Safari expects JWTs to be reused for at least an hour. Persist the
    // signed authorization across worker replicas and application restarts.
    const token = await this.read(this.db.pool,ref) ?? await this.db.transaction(async ({client}) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4152))',[reference]);
      const existing = await this.read(client,ref);
      if (existing) return existing;
      const exp = Math.floor(Date.now()/1000)+4*3600;
      const jwt = json({typ:'JWT',alg:'ES256'})+'.'+json({aud:audience,exp,...(subject && {sub:subject})});
      const signature = sign('sha256',Buffer.from(jwt),{key:keys.privateKey,dsaEncoding:'ieee-p1363'}).toString('base64url');
      const authorization = 'vapid t='+jwt+'.'+signature+', k='+keys.publicKey;
      const expiresAt = new Date(exp*1000);
      await client.query(`INSERT INTO push_vapid_cache(reference,expires_at) VALUES($1,$2)
        ON CONFLICT(reference) DO UPDATE SET expires_at=excluded.expires_at`,[reference,expiresAt]);
      await this.secrets.put(client,ref,authorization);
      return {authorization,expiresAt};
    });
    this.local.delete(reference);
    this.local.set(reference,token);
    if (this.local.size>cacheSize) this.local.delete(this.local.keys().next().value!);
    return token.authorization;
  }

  private async read(client:Pick<PoolClient,'query'>,ref:SecretReference) {
    const {rows:[cached]} = await client.query<{expiresAt:Date}>(
      'SELECT expires_at AS "expiresAt" FROM push_vapid_cache WHERE reference=$1',[ref.reference],
    );
    if (!cached || !fresh(cached.expiresAt)) return;
    const authorization = await this.secrets.read(client,ref);
    return authorization ? {authorization,expiresAt:cached.expiresAt} : undefined;
  }
}
