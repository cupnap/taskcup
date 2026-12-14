import {Inject,Injectable,type OnModuleDestroy,type OnModuleInit} from '@nestjs/common';
import {idSchema,localeDirection,securityAlertText,type Actor,type DeliveredEvent} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService,Database,EventBus} from '../../core';
import {admittedAccount} from '../../core/selectable-people';
import {siteBaseUrl} from '../../core/site-settings';
import {enqueueMailNotice,MailNotices} from '../mail';
import {SecurityDetect} from './alerts';

const template = 'security-detect.alert';
type Connection = Pick<PoolClient,'query'>;
const escapeAttribute = (value:string) => value.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;');
const escapeText = (value:string) => value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');

@Injectable()
export class SecurityDetectDelivery implements OnModuleInit,OnModuleDestroy {
  private readonly cleanup:(()=>void)[]=[];

  constructor(@Inject(Database) private readonly db:Database,@Inject(EventBus) private readonly bus:EventBus,
    @Inject(AccessService) private readonly access:AccessService,@Inject(MailNotices) private readonly notices:MailNotices,
    @Inject(SecurityDetect) private readonly alerts:SecurityDetect) {}

  onModuleInit() {
    this.cleanup.push(this.notices.register(template,(person,id,client)=>this.render(person,id,client)),
      this.bus.subscribe((event,signal)=>this.enqueue(event,signal),{
        name:'security-detect.mail',mode:'durable',types:['security-detect.alert.changed'],
      }));
  }

  onModuleDestroy() { for (const dispose of this.cleanup) dispose(); }

  // Low-severity findings stay in the list. Each recipient has an hourly ceiling of alert mail.
  private async enqueue(event:DeliveredEvent,signal:AbortSignal) {
    if (event.type!=='security-detect.alert.changed' || event.payload.status!=='open') return;
    const {id,kind,severity} = event.payload;
    await this.db.transaction(async ({client})=>{
      // Administrator rules choose between a quiet alert and a notification. Built-in findings mail from medium up.
      const {rows:[route]} = await client.query<{builtin:boolean;ruled:boolean;notify:boolean}>(`SELECT
          jsonb_array_length(a.evidence->'classifications')>0 OR a.kind<>'dlp' AS builtin,cardinality(a.rule_ids)>0 AS ruled,
          EXISTS(SELECT FROM security_detect_rules r WHERE r.id=ANY(a.rule_ids) AND r.action='notify') AS notify
        FROM security_detect_alerts a WHERE a.id=$1`,[id]);
      if (!route || !route.notify && (severity==='low' || !route.builtin)) return;
      await this.access.lockPermissionChanges(client,'shared');
      const {rows} = await client.query<Actor & {limit:number}>(`SELECT u.id,u.sysadmin,
          localization_user_language(coalesce(u.language_preference,u.language),u.language_inherited) AS language,
          '' AS "sessionId",s.mail_hourly_limit AS limit
        FROM security_detect_settings s JOIN users u ON u.id=ANY(s.recipient_ids)
        JOIN mail_verified_addresses v ON v.user_id=u.id AND v.email=u.email
        WHERE s.singleton AND (s.enabled OR $1='controlsWeakened') AND ${admittedAccount('u')} AND NOT u.service_account ORDER BY u.id`,[kind]);
      for (const {limit,...person} of rows) {
        signal.throwIfAborted();
        if (!await this.access.can(person,'security-detect.view',{},client,'read') || !await this.alerts.visibleAlert(person,id,client))
          continue;
        const {rows:[budget]} = await client.query<{sent:number}>(`INSERT INTO security_detect_mail_budget AS b(user_id,hour,sent)
          VALUES($1,date_trunc('hour',statement_timestamp()),1)
          ON CONFLICT (user_id,hour) DO UPDATE SET sent=least(b.sent+1,2147483647) RETURNING sent`,[person.id]);
        if (budget!.sent<=limit) await enqueueMailNotice(client,template,id,person.id);
      }
    });
  }

  private async render(person:Actor,id:string,client:Connection) {
    if (!idSchema.safeParse(id).success) return;
    const {rows:[listed]} = await client.query<Actor & {enabled:boolean}>(`SELECT u.id,u.sysadmin,
        localization_user_language(coalesce(u.language_preference,u.language),u.language_inherited) AS language,
        '' AS "sessionId",s.enabled
      FROM security_detect_settings s JOIN users u ON u.id=$1 AND u.id=ANY(s.recipient_ids)
      WHERE s.singleton AND ${admittedAccount('u')} AND NOT u.service_account`,[person.id]);
    if (!listed || !await this.access.can(listed,'security-detect.view',{},client,'read')) return;
    const alert = await this.alerts.visibleAlert(listed,id,client);
    if (!alert || alert.status==='resolved' || alert.status==='dismissed' || !listed.enabled && alert.kind!=='controlsWeakened') return;
    const locale = listed.language ?? 'en';
    const subject = securityAlertText(locale, 'subject');
    const label = securityAlertText(locale, 'action');
    const title = securityAlertText(locale, alert.kind);
    const link = new URL('/admin/security-detect/alerts/'+encodeURIComponent(id),await siteBaseUrl(client)).toString();
    return {subject,text:title+'\n\n'+label+' '+link,
      html:`<!doctype html><html lang="${locale}" dir="${localeDirection(locale)}"><meta charset="utf-8"><body>
        <p>${escapeText(title)}</p><p><a href="${escapeAttribute(link)}">${escapeText(label)}</a></p></body></html>`};
  }
}
