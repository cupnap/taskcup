import {Inject,Injectable,type OnModuleDestroy,type OnModuleInit} from '@nestjs/common';
import {AccessService,Database,EventBus,type Transaction} from '../../core';
import {lockNotificationState,publishNotificationChange} from '../notifications';

type Batch = {domain:string;kind:'claimed'|'released'|'grace';revision:string;after_user:string|null};
const batchSize = 256;

@Injectable()
export class DomainNotices implements OnModuleInit,OnModuleDestroy {
  private unsubscribe?:()=>void;
  constructor(@Inject(Database) private readonly db:Database,@Inject(EventBus) private readonly bus:EventBus,
    @Inject(AccessService) private readonly access:AccessService) {}

  onModuleInit() {
    this.unsubscribe=this.bus.subscribe(async (event,signal)=>{
      if (event.type!=='sso.configuration.changed' || event.payload.kind!=='domain' || !event.payload.id) return;
      const id=event.payload.id;
      for (;;) {
        signal.throwIfAborted();
        if (!await this.db.transaction(tx=>this.page(tx,id))) return;
      }
    },{mode:'durable',name:'sso.domain-notices',fromBeginning:true,types:['sso.configuration.changed']});
  }
  onModuleDestroy() { this.unsubscribe?.(); }

  private async page(tx:Transaction,id:string) {
    const {client}=tx;
    const {rows:[batch]}=await client.query<Batch>(`SELECT domain,kind,revision,after_user FROM sso_domain_notices
      WHERE domain_id=$1 AND pending ORDER BY lane LIMIT 1 FOR UPDATE`,[id]);
    if (!batch) return false;
    const values:(string|null)[]=[batch.after_user];
    const domainFilter=batch.kind==='grace'?'':"AND split_part(email,'@',2)=$"+values.push(batch.domain);
    const {rows}=await client.query<{id:string;sysadmin:boolean}>(`SELECT id,sysadmin FROM users
      WHERE active AND NOT service_account AND status='active' AND ($1::uuid IS NULL OR id>$1) ${domainFilter}
      ORDER BY id LIMIT ${batchSize} FOR SHARE`,values);
    const recipients:string[]=[];
    for (const person of rows) {
      if (batch.kind!=='grace' || await this.access.can({...person,sessionId:''},'sso.manage',{},client,'read'))
        recipients.push(person.id);
    }
    if (recipients.length) {
      await lockNotificationState(tx,recipients);
      await client.query(`WITH added AS (
        INSERT INTO notifications(user_id,system_notice,first_event_at,last_event_at)
        SELECT user_id,$2,statement_timestamp(),statement_timestamp() FROM notification_state WHERE user_id=ANY($1::uuid[])
        RETURNING user_id
      ) UPDATE notification_state n SET unread_count=unread_count+1 FROM added a WHERE n.user_id=a.user_id`,
      [recipients,'sso.domain.'+batch.kind]);
      await client.query(`INSERT INTO mail_delivery(user_id,security_kind,security_address_hash,security_address_verified_at,sso_notice_id)
        SELECT u.id,$2,encode(sha256(convert_to(u.email,'UTF8')),'hex'),v.verified_at,n.revision
        FROM users u JOIN mail_verified_addresses v ON v.user_id=u.id AND v.email=u.email
        JOIN sso_domain_notices n ON n.revision=$3 AND n.changed_at>=v.verified_at
        WHERE u.id=ANY($1::uuid[]) AND EXISTS (SELECT FROM mail_smtp)`,[recipients,'sso-'+batch.kind,batch.revision]);
      publishNotificationChange(tx,recipients);
    }
    // The cursor and both deliveries commit together. Replayed events can resume a partial batch.
    await client.query('UPDATE sso_domain_notices SET after_user=$2,pending=$3 WHERE revision=$1',
      [batch.revision,rows.at(-1)?.id ?? batch.after_user,rows.length===batchSize]);
    return true;
  }
}
