import type {CacheProvider} from '@node-saml/node-saml';
import {Database, tokenHash} from '../../core';
import {rejected,type Provider} from './federation';
import type {Reauthentication} from './reauth';

// Each request ID is scoped to the provider revision, RelayState and initiating browser.
// Assertion IDs, on the other hand, must stay single-use across all of its browsers.
export class SamlCache implements CacheProvider {
  private readonly parameters:string[];
  completedReauth?:Reauthentication;
  constructor(private readonly db:Database, private readonly provider:Provider, state:string, browser:string,
    private readonly reauth?:Reauthentication) {
    this.parameters = [tokenHash(state),tokenHash(browser),provider.id,String(provider.revision)];
  }

  async saveAsync(key:string,value:string) {
    const {rowCount} = await this.db.pool.query(`INSERT INTO sso_requests(state_hash,browser_hash,provider_id,revision,payload)
      SELECT $1,$2,id,revision,jsonb_build_object('id',$5::text,'value',$6::text,'reauth',$7::jsonb) FROM sso_providers
      WHERE id=$3 AND revision=$4 AND enabled`,[...this.parameters,key,value,this.reauth ?? null]);
    if (!rowCount) throw rejected();
    return {value,createdAt:Date.now()};
  }

  private readonly where = `WHERE state_hash=$1 AND browser_hash=$2 AND provider_id=$3
    AND revision=$4 AND expires_at>statement_timestamp() AND payload->>'id'=$5`;

  async getAsync(key:string) {
    const {rows:[row]} = await this.db.pool.query<{value:string}>(
      "SELECT payload->>'value' AS value FROM sso_requests "+this.where,[...this.parameters,key]);
    return row?.value ?? null;
  }

  async consumeAsync(key:string) {
    const {rows:[row]} = await this.db.pool.query<{value:string;reauth:Reauthentication|null}>(
      'DELETE FROM sso_requests '+this.where+" RETURNING payload->>'value' AS value,payload->'reauth' AS reauth",
      [...this.parameters,key]);
    if (row?.reauth) this.completedReauth = row.reauth;
    return row?.value ?? null;
  }

  async removeAsync(key:string|null) {
    return key ? this.consumeAsync(key) : null;
  }

  async saveIfAbsentAsync(key:string,_value:string,expiresAtMs:number) {
    const digest = tokenHash(JSON.stringify(['saml:assertion',this.provider.id,key]));
    const {rowCount} = await this.db.pool.query(`INSERT INTO sso_requests(state_hash,browser_hash,provider_id,revision,payload,expires_at)
      VALUES($1,'',$2,$3,'{}',to_timestamp($4::double precision/1000)) ON CONFLICT DO NOTHING`,
    [digest,this.provider.id,this.provider.revision,expiresAtMs]);
    return rowCount===1;
  }
}
