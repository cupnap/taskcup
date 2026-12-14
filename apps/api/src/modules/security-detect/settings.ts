import {Inject,Injectable} from '@nestjs/common';
import type {Actor,DetectionSettings,DetectionSettingsInput} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService,ApiError,Database} from '../../core';
import {admittedAccount} from '../../core/selectable-people';
import {detectionWeakening,recordDetectionWeakened} from './controls';

export type Connection = Pick<PoolClient,'query'>;
export type Policy = DetectionSettings & {changedAt:string;dlpOffFrom:string;dlpOnFrom:string};
const fields = `version,enabled,dlp_enabled AS "dlpEnabled",alert_on_partial_scan AS "alertOnPartialScan",window_minutes AS "windowMinutes",
  login_threshold AS "loginThreshold",delete_threshold AS "deleteThreshold",
  export_threshold AS "exportThreshold",permission_threshold AS "permissionThreshold",mail_hourly_limit AS "mailHourlyLimit",
  ocr_enabled AS "ocrEnabled",ocr_daily_limit AS "ocrDailyLimit",
  recipient_ids AS "recipientIds"`;

@Injectable()
export class SecurityDetectSettings {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService) {}

  async read() {
    return (await this.db.pool.query<DetectionSettings>(`SELECT ${fields} FROM security_detect_settings WHERE singleton`)).rows[0]!;
  }

  async activePolicy(client:Connection) {
    const {rows:[policy]} = await client.query<Policy>(`SELECT ${fields},changed_at::text AS "changedAt",
      dlp_off_from::text AS "dlpOffFrom",dlp_on_from::text AS "dlpOnFrom" FROM security_detect_settings WHERE singleton AND enabled FOR SHARE`);
    return policy;
  }

  save(actor:Actor,input:DetectionSettingsInput) {
    return this.db.transaction(async tx=>{
      const {client} = tx;
      const {rows:[before]} = await client.query<DetectionSettings>(
        `SELECT ${fields} FROM security_detect_settings WHERE singleton AND version=$1 FOR UPDATE`,[input.version]);
      if (!before) throw new ApiError(409,'CONFLICT','Security detection settings have changed');
      if (input.recipientIds.length) {
        const people = await client.query<Omit<Actor,'sessionId'>>(
          `SELECT u.id,u.sysadmin,
            localization_user_language(coalesce(u.language_preference,u.language),u.language_inherited) AS language
            FROM users u WHERE u.id=ANY($1::uuid[])
            AND NOT u.service_account AND ${admittedAccount('u')}
            AND EXISTS (SELECT FROM mail_verified_addresses v WHERE v.user_id=u.id AND v.email=u.email)
            ORDER BY u.id FOR SHARE OF u`,[input.recipientIds],
        );
        if (people.rowCount!==input.recipientIds.length) throw unavailableRecipient();
        for (const person of people.rows)
          if (!await this.access.can({...person,sessionId:''},'security-detect.view',{},client,'read')) throw unavailableRecipient();
      }
      const {rows:[updated]} = await client.query<DetectionSettings>(`UPDATE security_detect_settings
        SET version=version+1,changed_at=CASE WHEN
          (enabled,dlp_enabled,window_minutes,login_threshold,delete_threshold,export_threshold,permission_threshold)
          IS DISTINCT FROM ($2::boolean,$3::boolean,$4::smallint,$5::integer,$6::integer,$7::integer,$8::integer)
          THEN statement_timestamp() ELSE changed_at END,
          dlp_off_from=CASE WHEN enabled AND dlp_enabled AND NOT ($2 AND $3) THEN statement_timestamp() ELSE dlp_off_from END,
          dlp_on_from=CASE WHEN NOT (enabled AND dlp_enabled) AND $2 AND $3 THEN statement_timestamp() ELSE dlp_on_from END,enabled=$2,dlp_enabled=$3,window_minutes=$4,
          login_threshold=$5,delete_threshold=$6,export_threshold=$7,permission_threshold=$8,recipient_ids=$9,mail_hourly_limit=$10,
          ocr_enabled=$11,ocr_daily_limit=$12,alert_on_partial_scan=coalesce($13,alert_on_partial_scan)
        WHERE singleton AND version=$1 RETURNING ${fields}`,[input.version,input.enabled,input.dlpEnabled,
        input.windowMinutes,input.loginThreshold,input.deleteThreshold,input.exportThreshold,input.permissionThreshold,input.recipientIds,
        input.mailHourlyLimit,input.ocrEnabled,input.ocrDailyLimit,input.alertOnPartialScan ?? null]);
      await recordDetectionWeakened(tx,actor.id,detectionWeakening(before,updated!));
      return updated!;
    });
  }
}

// Content written during the latest period with checking off is not checked; content written while
// it was on is, whatever thresholds change before its event arrives. Earlier off periods are not
// remembered: what they left in the outbox is checked rather than dropped.
export const writtenWhileDlpOn = (createdAt:string,offFrom:string,onFrom:string) =>
  `NOT (${createdAt}>=${offFrom} AND ${createdAt}<${onFrom})`;

const unavailableRecipient = () => new ApiError(404,'NOT_FOUND','Resource not found');
