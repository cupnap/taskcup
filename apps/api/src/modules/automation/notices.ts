import {Inject,Injectable,type OnModuleDestroy,type OnModuleInit} from '@nestjs/common';
import {localizationText,type Actor,type AppLocale,type DeliveredEvent} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {activeRuleOwner,pausedNotice} from './owner';
import {readableAutomationRuns} from './visibility';
import {AccessService,Database,EventBus} from '../../core';
import {enqueueMailNotice,escapeMailHtml,MailNotices} from '../mail';

const failed='automation.failure';
const budget='automation.budget';
type Connection=Pick<PoolClient,'query'>;
function message(actor: Actor, template: string, fields?: Record<string, number>) {
  const locale = actor.language ?? 'en';
  return {
    subject: localizationText(locale, 'notice.' + template + '.subject')!,
    text: localizationText(locale, 'notice.' + template + '.body')!,
    fields, renderHtml: (body: string) => '<p>' + escapeMailHtml(body) + '</p>',
  };
}

@Injectable()
export class AutomationNotices implements OnModuleInit,OnModuleDestroy {
  private readonly cleanup:(()=>void)[]=[];
  constructor(@Inject(Database) private readonly db:Database,@Inject(EventBus) private readonly bus:EventBus,
    @Inject(MailNotices) private readonly notices:MailNotices,@Inject(AccessService) private readonly access:AccessService) {}
  onModuleInit(){
    this.cleanup.push(this.notices.register(failed,(actor,reference,client)=>this.failureMessage(actor,reference,client)),
      this.notices.register(pausedNotice,(actor,reference,client)=>this.pausedMessage(actor,reference,client)),
      this.notices.register(budget,(actor,reference,client)=>this.budgetMessage(actor,reference,client)),
      this.bus.subscribe(event=>this.enqueue(event),{name:'automation.notices',mode:'durable',types:['permissions.changed','project.member.changed','session.revoked','automation.run.finished','automation.usage.threshold']}));
  }
  onModuleDestroy(){for(const cleanup of this.cleanup.splice(0))cleanup();}
  async enqueue(event:DeliveredEvent) {
    if(event.type==='permissions.changed' || event.type==='project.member.changed' || event.type==='session.revoked') {
      const projectId=event.type==='session.revoked'?null:event.payload.projectId;
      const member=event.type==='permissions.changed'?null:event.payload.userId;
      let after:string|null=null;
      for (;;) {
        const last:string|null=await this.db.transaction(async tx=>{
          await this.access.lockPermissionChanges(tx.client,'shared');
          const {rows}=await tx.client.query<{id:string;ownerId:string;projectIds:string[]|null}>(`SELECT id,owner_id AS "ownerId",project_ids AS "projectIds"
            FROM automation_rules WHERE enabled AND NOT deleted AND ($2::uuid IS NULL OR owner_id=$2)
            AND ($1::uuid=ANY(project_ids) OR ($1 IS NULL AND EXISTS (SELECT FROM users WHERE id=$2 AND NOT active)))
            AND ($3::uuid IS NULL OR id>$3) ORDER BY id LIMIT 50 FOR UPDATE`,[projectId,member,after]);
          for (const rule of rows) await activeRuleOwner(tx,this.access,rule);
          return rows.length===50?rows[49]!.id:null;
        });
        if (!last) break;
        after=last;
      }
    }
    if(event.type==='automation.run.finished' && ['limited','failed'].includes(event.payload.status)){
      const {rows:[row]}=await this.db.pool.query<{id:string;sysadmin:boolean;language:AppLocale}>(`SELECT u.id,u.sysadmin,localization_user_language(coalesce(u.language_preference,u.language),u.language_inherited) AS language FROM automation_runs r
        JOIN automation_rules d ON d.id=r.rule_id AND d.version=r.rule_version JOIN users u ON u.id=d.owner_id AND u.active AND NOT u.service_account
        WHERE r.id=$1 AND d.id=$2 AND d.notify_on_error AND NOT d.deleted AND r.status IN ('failed','limited')`,
        [event.payload.runId,event.payload.ruleId]);
      if(row && await this.failureMessage({...row,sessionId:''},event.payload.runId,this.db.pool))
        await enqueueMailNotice(this.db.pool,failed,event.payload.runId,row.id);
    }
    if(event.type==='automation.usage.threshold'){
      const {rows}=await this.db.pool.query<{id:string;sysadmin:boolean}>(`SELECT u.id,u.sysadmin FROM users u
        JOIN mail_verified_addresses v ON v.user_id=u.id AND v.email=u.email WHERE u.active AND NOT u.service_account`);
      for(const user of rows){
        if(await this.access.can({...user,sessionId:''},'automation.admin'))
          await enqueueMailNotice(this.db.pool,budget,event.payload.month+'/'+event.payload.threshold,user.id);
      }
    }
  }
  private async failureMessage(actor:Actor,id:string,client:Connection) {
    const {rows:[row]}=await client.query<{project_id:string|null}>(`SELECT d.project_id FROM automation_rules d
      JOIN automation_runs r ON r.rule_id=d.id WHERE r.id=$1 AND d.owner_id=$2 AND NOT d.deleted AND d.notify_on_error
      AND d.version=r.rule_version AND r.status IN ('failed','limited')`,[id,actor.id]);
    if(!row || (row.project_id && !await this.access.can(actor,'project.view',{projectId:row.project_id},client)))return;
    if(!(await readableAutomationRuns(this.access,client,actor,[id])).length)return;
    return message(actor, failed);
  }
  private async pausedMessage(actor:Actor,reference:string,client:Connection) {
    const [id,version]=reference.split('/');
    const {rowCount}=await client.query(`SELECT FROM automation_rules
      WHERE id=$1 AND owner_id=$2 AND version=$3 AND NOT enabled AND NOT deleted`,[id,actor.id,version]);
    if (!rowCount) return;
    return message(actor, pausedNotice);
  }
  private async budgetMessage(actor:Actor,reference:string,client:Connection) {
    if(!await this.access.can(actor,'automation.admin',{},client))return;
    const threshold=reference.endsWith('/100')?100:80;
    return message(actor, budget, {threshold});
  }
}
