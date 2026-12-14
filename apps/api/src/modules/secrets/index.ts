import { Inject, Injectable, Module } from '@nestjs/common';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { maintenanceTransaction } from '../../core/transaction-settings';

const versionId = /^[a-zA-Z0-9_-]{1,64}$/;
export class SecretKeys {
  private readonly keys = new Map<string, Buffer>();
  readonly active: string;
  constructor(active = process.env.TASKCUP_SECRET_ACTIVE_KEY, ring = process.env.TASKCUP_SECRET_KEYS) {
    if (!ring) throw Error('TASKCUP_SECRET_KEYS must contain versioned 32-byte AES keys');
    for (const entry of ring.split(',')) {
      const parts = entry.split(':');
      const [version, encoded] = parts;
      if (parts.length !== 2 || !version || !versionId.test(version) || this.keys.has(version) || !encoded)
        throw Error('TASKCUP_SECRET_KEYS contains an invalid or duplicate version');
      const key = Buffer.from(encoded, 'base64');
      if (key.length !== 32 || key.toString('base64') !== encoded)
        throw Error('TASKCUP_SECRET_KEYS requires base64-encoded 32-byte keys');
      this.keys.set(version, key);
    }
    if (!active || !this.keys.has(active)) throw Error('TASKCUP_SECRET_ACTIVE_KEY must select a configured key');
    this.active = active;
  }
  get versions() { return [...this.keys.keys()]; }

  get(version: string) {
    const key = this.keys.get(version);
    if (!key) throw Error('Encryption key version unavailable');
    return key;
  }
}

export interface SecretReference { namespace: string; reference: string }
export const loginProofSecret = {namespace:'account-login-proof',reference:'instance'} as const;
type Connection = Pick<PoolClient,'query'>;
type Sealed = {key_id:string; nonce:Buffer; ciphertext:Buffer; tag:Buffer};
function associatedData(ref: SecretReference, keyId: string) {
  return Buffer.from(JSON.stringify(['taskcup.integration-secret.v1',ref.namespace,ref.reference,keyId]));
}

// Pass the integration's transaction client to persist configuration and its secret atomically.
@Injectable()
export class SecretStore {
  constructor(@Inject(SecretKeys) private readonly keys: SecretKeys) {}
  async metadata(db: Connection, ref: SecretReference) {
    const result = await db.query('SELECT 1 FROM integration_secrets WHERE namespace=$1 AND reference=$2',[ref.namespace,ref.reference]);
    return {configured: !!result.rowCount};
  }
  // One read for a page of references: which of them hold a secret.
  async configured(db: Connection, namespace: string, references: readonly string[]) {
    if (!references.length) return new Set<string>();
    const {rows} = await db.query<{reference: string}>(
      'SELECT reference FROM integration_secrets WHERE namespace=$1 AND reference=ANY($2::text[])', [namespace, references],
    );
    return new Set(rows.map(row => row.reference));
  }
  async put(db: Connection, ref: SecretReference, secret: string) {
    const id = this.keys.active;
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm',this.keys.get(id),nonce);
    cipher.setAAD(associatedData(ref,id));
    const ciphertext = Buffer.concat([cipher.update(secret,'utf8'),cipher.final()]);
    await db.query(
      `INSERT INTO integration_secrets(namespace,reference,key_id,nonce,ciphertext,tag) VALUES($1,$2,$3,$4,$5,$6)
       ON CONFLICT(namespace,reference) DO UPDATE SET key_id=excluded.key_id,nonce=excluded.nonce,
         ciphertext=excluded.ciphertext,tag=excluded.tag`,
      [ref.namespace,ref.reference,id,nonce,ciphertext,cipher.getAuthTag()],
    );
  }
  async read(db: Connection, ref: SecretReference) {
    const {rows:[row]} = await db.query<Sealed>(
      'SELECT key_id,nonce,ciphertext,tag FROM integration_secrets WHERE namespace=$1 AND reference=$2',[ref.namespace,ref.reference],
    );
    if (!row) return null;
    return this.open(ref,row);
  }
  async remove(db: Connection, ref: SecretReference) {
    await db.query('DELETE FROM integration_secrets WHERE namespace=$1 AND reference=$2',[ref.namespace,ref.reference]);
  }
  private open(ref: SecretReference, row: Sealed) {
    try {
      const decipher = createDecipheriv('aes-256-gcm',this.keys.get(row.key_id),row.nonce,{authTagLength:16});
      decipher.setAAD(associatedData(ref,row.key_id));
      decipher.setAuthTag(row.tag);
      return Buffer.concat([decipher.update(row.ciphertext),decipher.final()]).toString('utf8');
    } catch {
      throw Error('Integration secret could not be decrypted');
    }
  }
  async rotateBatch(client: PoolClient) {
    // A newly inserted secret is invisible until its writer commits. Wait for
    // in-flight writes before taking the batch snapshot and hold that boundary
    // until the batch commits.
    await client.query('LOCK TABLE integration_secrets IN SHARE ROW EXCLUSIVE MODE');
    const {rows} = await client.query<SecretReference & Sealed>(
      `SELECT namespace,reference,key_id,nonce,ciphertext,tag FROM integration_secrets
       WHERE key_id<>$1 ORDER BY namespace,reference LIMIT 100 FOR UPDATE`,[this.keys.active],
    );
    for (const row of rows) await this.put(client,row,this.open(row,row));
    return rows.length;
  }
}

export async function rotateSecrets(pool: Pool, store: SecretStore) {
  let count = 0;
  for (;;) {
    let updated = 0;
    await maintenanceTransaction(pool, async client => { updated = await store.rotateBatch(client); });
    count += updated;
    if (updated < 100) return count;
  }
}

@Module({providers:[{provide:SecretKeys,useFactory:()=>new SecretKeys()},SecretStore],exports:[SecretStore,SecretKeys]})
export class SecretsModule {}
export {SecretsModule as featureModule};
