import {Inject,Injectable} from '@nestjs/common';
import {createHash,ECDH,timingSafeEqual} from 'node:crypto';
import type {Actor,PushDevice,PushRegistration,PushUpdate} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {ApiError,Database} from '../../core';
import {siteOutbound} from '../../core/outbound';
import {destinationHost} from '../../core/outbound-policy';
import {positiveInteger} from '../../core/outbox';
import {SecretStore} from '../secrets';
import {PushKeys} from './keys';
import {pushAccountJoins,pushAccountLive} from './eligibility';
import {PushSettings,pushProvider} from './policy';

const columns = 'id,kinds,version,session_id=$2 AS "currentSession",created_at AS "createdAt"';
const deviceNotFound = () => new ApiError(404,'NOT_FOUND','Resource not found');
export const pushDeviceSecret = (id:string) => ({namespace:'push-device',reference:id});
export type PushDestination = Pick<PushRegistration,'endpoint'|'p256dh'|'auth'>;
type DeviceRow = Omit<PushDevice,'createdAt'> & {createdAt:Date};

const deviceView = (row:DeviceRow):PushDevice => ({...row,createdAt:row.createdAt.toISOString()});

function validDestination(endpoint:URL,{p256dh,auth}:PushRegistration):PushDestination {
  const key = Buffer.from(p256dh,'base64url');
  const authKey = Buffer.from(auth,'base64url');
  try {
    if (key[0] !== 4 || key.length !== 65 || key.toString('base64url') !== p256dh ||
      authKey.length !== 16 || authKey.toString('base64url') !== auth) throw Error();
    ECDH.convertKey(key,'prime256v1');
  } catch {
    throw new ApiError(400,'INVALID_INPUT','Invalid Web Push subscription keys');
  }
  return {endpoint:endpoint.toString(),p256dh,auth};
}

@Injectable()
export class PushDevices {
  private readonly deviceLimit = Math.min(50,positiveInteger('PUSH_DEVICE_LIMIT',10));

  constructor(@Inject(Database) private readonly db:Database,
    @Inject(SecretStore) private readonly secrets:SecretStore,
    @Inject(PushKeys) private readonly keys:PushKeys,
    @Inject(PushSettings) private readonly settings:PushSettings) {}

  async configuration(actor:Actor) {
    const {publicKey} = await this.keys.get();
    const {rows} = await this.db.pool.query<DeviceRow>(
      `SELECT ${columns} FROM push_devices WHERE user_id=$1 AND EXISTS (
        SELECT 1 FROM sessions s WHERE s.id=push_devices.session_id AND account_session_live(s)
      ) ORDER BY created_at,id`,[actor.id,actor.sessionId],
    );
    return {publicKey,devices:rows.map(deviceView)};
  }

  async register(actor:Actor,input:PushRegistration) {
    if (input.userId && input.userId.toLowerCase()!==actor.id)
      throw new ApiError(409,'PUSH_ACCOUNT_CHANGED','Sign in with the account that requested this subscription');
    const policy = await this.settings.read();
    const url = pushProvider(input.endpoint,policy);
    const destination = validDestination(url,input);
    // Administrator-added hostnames may resolve to private addresses. The
    // shared transport pins and rechecks DNS independently at actual delivery.
    if (policy.additionalHosts.includes(destinationHost(url)))
      await siteOutbound(this.db.pool,{publicOnly:true}).check(destination.endpoint);
    const raw = JSON.stringify(destination);
    const fingerprint = createHash('sha256').update(destination.endpoint).digest();
    return this.db.transaction(async tx => {
      const {client} = tx;
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4151))',[actor.id]);
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended(encode($1,'hex'),4152))",[fingerprint]);
      const {rowCount:live} = await client.query(
        'SELECT 1 FROM sessions WHERE id=$1 AND user_id=$2 AND account_session_live(sessions) FOR KEY SHARE',
        [actor.sessionId,actor.id],
      );
      if (!live) throw new ApiError(401,'UNAUTHENTICATED','Session expired');
      const {rows} = await client.query<DeviceRow & {same:boolean;ownerId:string}>(`
        SELECT ${columns},endpoint_hash=$3 AS same,user_id AS "ownerId" FROM push_devices
        WHERE (user_id=$1 AND session_id=$2) OR endpoint_hash=$3 ORDER BY id FOR UPDATE`,
      [actor.id,actor.sessionId,fingerprint]);
      const existing = rows.find(row=>row.currentSession);
      const matching = rows.find(row=>row.same);
      const saved = matching && await this.secrets.read(client,pushDeviceSecret(matching.id));
      const sameSubscription = typeof saved==='string' && Buffer.byteLength(saved)===Buffer.byteLength(raw) &&
        timingSafeEqual(Buffer.from(saved),Buffer.from(raw));
      if (existing && matching?.id===existing.id && sameSubscription) {
        const {same:_,ownerId:__,...device} = existing;
        return deviceView(device);
      }
      if (existing?.id!==input.replace?.id.toLowerCase() || existing?.version!==input.replace?.version)
        throw new ApiError(409,'CONFLICT','Reload push settings before replacing this device');
      if (matching && matching.id!==existing?.id) {
        const {rowCount:liveBinding} = await client.query(`SELECT 1 FROM push_devices d ${pushAccountJoins}
          WHERE d.id=$1 AND ${pushAccountLive}`,[matching.id]);
        if (liveBinding && !sameSubscription) throw new ApiError(409,'CONFLICT','This subscription is unavailable');
        await client.query('DELETE FROM push_devices WHERE id=$1',[matching.id]);
        tx.publish({type:'push.device.changed',payload:{id:matching.id,userId:matching.ownerId,operation:'removed'}});
      }
      await client.query(`WITH expired AS (
          SELECT d.id FROM push_devices d JOIN sessions s ON s.id=d.session_id
          WHERE d.user_id=$1 AND NOT account_session_live(s) ORDER BY d.id FOR UPDATE OF d SKIP LOCKED
        ) DELETE FROM push_devices d USING expired e WHERE d.id=e.id`,[actor.id]);
      const {rows:[limit]} = await client.query<{total:number}>(
        'SELECT count(*)::integer AS total FROM push_devices WHERE user_id=$1',[actor.id],
      );
      if (!existing && limit!.total >= this.deviceLimit)
        throw new ApiError(409,'PUSH_DEVICE_LIMIT','Remove an existing push device to add another');
      if (existing) await client.query('DELETE FROM push_devices WHERE id=$1',[existing.id]);
      const {rows:[inserted]} = await client.query<DeviceRow>(
        `INSERT INTO push_devices(user_id,session_id,endpoint_hash,kinds) VALUES($1,$2,$3,$4)
         ON CONFLICT DO NOTHING RETURNING ${columns}`,[actor.id,actor.sessionId,fingerprint,input.kinds],
      );
      if (!inserted) throw new ApiError(409,'CONFLICT','This subscription is unavailable');
      await this.secrets.put(client,pushDeviceSecret(inserted.id),raw);
      tx.publish({type:'push.device.changed',payload:{id:inserted.id,userId:actor.id,operation:'registered'}});
      return deviceView(inserted);
    });
  }

  async update(actor:Actor,id:string,input:PushUpdate) {
    return this.db.transaction(async tx => {
      const existing = await this.lock(tx.client,actor,id);
      if (existing.version !== input.version) throw new ApiError(409,'CONFLICT','Reload push settings before saving');
      const {rows:[updated]} = await tx.client.query<DeviceRow>(
        `UPDATE push_devices SET kinds=$3,version=version+1 WHERE id=$1 RETURNING ${columns}`,
        [id,actor.sessionId,input.kinds],
      );
      tx.publish({type:'push.device.changed',payload:{id,userId:actor.id,operation:'updated'}});
      return deviceView(updated!);
    });
  }

  async remove(actor:Actor,id:string) {
    await this.db.transaction(async tx => {
      await this.lock(tx.client,actor,id);
      await tx.client.query('DELETE FROM push_devices WHERE id=$1',[id]);
      tx.publish({type:'push.device.changed',payload:{id,userId:actor.id,operation:'removed'}});
      return {id};
    });
  }

  private async lock(client:PoolClient,actor:Actor,id:string) {
    const {rows:[existing]} = await client.query<{version:number}>(
      'SELECT version FROM push_devices WHERE id=$1 AND user_id=$2 FOR UPDATE',[id,actor.id],
    );
    if (!existing) throw deviceNotFound();
    return existing;
  }
}
