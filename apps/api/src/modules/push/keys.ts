import {Inject,Injectable} from '@nestjs/common';
import {generateKeyPairSync} from 'node:crypto';
import type {PoolClient} from 'pg';
import {Database} from '../../core';
import {SecretStore} from '../secrets';

const reference = {namespace:'push-vapid',reference:'site'};
type VapidKey = {publicKey:string; privateKey:string};

@Injectable()
export class PushKeys {
  constructor(@Inject(Database) private readonly db:Database,
    @Inject(SecretStore) private readonly secrets:SecretStore) {}

  private async read(client:Pick<PoolClient,'query'>) {
    const stored = await this.secrets.read(client,reference);
    return stored ? JSON.parse(stored) as VapidKey : null;
  }

  async get() {
    const existing = await this.read(this.db.pool);
    if (existing) return existing;
    return this.db.transaction(async ({client}) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('push-vapid',4150))");
      const initialized = await this.read(client);
      if (initialized) return initialized;
      const {publicKey,privateKey} = generateKeyPairSync('ec',{namedCurve:'prime256v1'});
      const {x,y} = publicKey.export({format:'jwk'});
      const key = {
        publicKey:Buffer.concat([Buffer.from([4]),Buffer.from(x!,'base64url'),Buffer.from(y!,'base64url')]).toString('base64url'),
        privateKey:privateKey.export({format:'pem',type:'pkcs8'}).toString(),
      };
      await this.secrets.put(client,reference,JSON.stringify(key));
      return key;
    });
  }
}
