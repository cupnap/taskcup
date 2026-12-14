import {admittedAccount} from '../../core/selectable-people';
import {Inject, Injectable} from '@nestjs/common';
import {type Actor} from '@taskcup/shared';
import {type PoolClient} from 'pg';
import {Database, resourceNotFound, wakeWorkOnCommit, type Transaction} from '../../core';
import {mailDeliveryWork} from './delivery-claims';

import {mailHtmlRoot, mailSubject, mailTranslator, type MailLanguage} from './messages';

type Connection=Pick<PoolClient,'query'>;
type Message={subject:string;text:string;html?:string;renderHtml?:(body:string)=>string;fields?:Record<string,string|number>};
type Renderer=(recipient:Actor,reference:string,connection:Connection)=>Promise<Message|undefined>;
type TransactionalNotice = {
  render:(recipient:Actor,reference:string,connection:PoolClient)=>Promise<Message|undefined>;
  unsubscribe?:(userId:string,reference:string,tx:Transaction)=>Promise<void>;
};

type Admission=(recipient:Actor,reference:string,connection:PoolClient)=>Promise<boolean>;
@Injectable()
export class MailNotices {
  private readonly notices=new Map<string,{render:Renderer;admit?:Admission}>();
  private readonly transactional=new Map<string,TransactionalNotice>();

  constructor(@Inject(Database) private readonly db:Database) {}

  register(template:string,render:Renderer,admit?:Admission) {
    this.requireUnique(template);
    this.notices.set(template,{render,admit});
    return ()=>{this.notices.delete(template);};
  }
  async render(template:string,reference:string,actor:Actor,connection:Connection,
    locale:MailLanguage = {language:actor.language ?? 'en'}) {
    const original = await this.notices.get(template)?.render(actor,reference,connection);
    if (!original) return;
    if (!original.renderHtml) return original;
    const translate = mailTranslator(locale);
    const subject = translate('notice.' + template + '.subject', original.subject, original.fields);
    const text = translate('notice.' + template + '.body', original.text, original.fields);
    return {subject: mailSubject(subject), text,
      html: mailHtmlRoot(locale.language) + '<meta charset="utf-8">' + original.renderHtml(text) + '</html>'};
  }
  admission(template:string) {
    return this.notices.get(template)?.admit;
  }

  registerTransactional(template:string,notice:TransactionalNotice) {
    this.requireUnique(template);
    this.transactional.set(template,notice);
    return ()=>{this.transactional.delete(template);};
  }

  transactionalNotice(template:string) { return this.transactional.get(template); }

  unsubscribe(deliveryId:string) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      const {rows:[row]} = await client.query<{user_id:string;notice_template:string;notice_reference:string}>(`
        SELECT d.user_id,d.notice_template,d.notice_reference FROM mail_delivery d
        WHERE d.id=$1 AND d.state IN ('sending','sent','uncertain') AND d.notice_reference IS NOT NULL
          AND ${verifiedNoticeRecipient('d.recipient_at_attempt')}`,[deliveryId]);
      if (!row) throw resourceNotFound();
      const unsubscribe = this.transactional.get(row.notice_template)?.unsubscribe;
      if (!unsubscribe) throw resourceNotFound();
      await unsubscribe(row.user_id,row.notice_reference,tx);
    });
  }

  private requireUnique(template:string) {
    if(this.notices.has(template) || this.transactional.has(template))throw Error('Duplicate mail notice template');
  }
}
export async function enqueueMailNotice(client:Connection,template:string,reference:string,userId:string,ownerId?:string) {
  const {rowCount} = await client.query(`INSERT INTO mail_delivery(user_id,notice_template,notice_reference,notice_verified_at,notice_owner_id)
    SELECT u.id,$1,$2,v.verified_at,$4 FROM users u JOIN mail_verified_addresses v ON v.user_id=u.id AND v.email=u.email
    WHERE u.id=$3 AND ${admittedAccount('u')} AND NOT u.service_account ON CONFLICT DO NOTHING`,[template,reference,userId,ownerId??null]);
  if (rowCount) wakeWorkOnCommit(client,mailDeliveryWork);
}

export function enqueueMailNotices(client:Connection,template:string,reference:string,userIds:readonly string[]) {
  return enqueueMailNoticeBatch(client,template,[{reference,userIds}]);
}
export async function enqueueMailNoticeBatch(client:Connection,template:string,notices: {reference:string;userIds:readonly string[]}[]) {
  if (!notices.some(notice => notice.userIds.length)) return;
  const {rowCount} = await client.query(`INSERT INTO mail_delivery(user_id,notice_template,notice_reference,notice_verified_at)
    SELECT u.id,$1,notice.reference,v.verified_at
    FROM jsonb_to_recordset($2::jsonb) notice(reference text,"userIds" uuid[])
    CROSS JOIN LATERAL unnest(notice."userIds") target(id)
    JOIN users u ON u.id=target.id JOIN mail_verified_addresses v ON v.user_id=u.id AND v.email=u.email
    WHERE ${admittedAccount('u')} AND NOT u.service_account ON CONFLICT DO NOTHING`, [template,JSON.stringify(notices)]);
  if (rowCount) wakeWorkOnCommit(client,mailDeliveryWork);
}
export const verifiedNoticeRecipient=(email:string)=>`EXISTS (SELECT FROM users u JOIN mail_verified_addresses v ON v.user_id=u.id AND v.email=u.email
  WHERE u.id=d.user_id AND ${admittedAccount('u')} AND NOT u.service_account AND u.email=${email} AND v.verified_at=d.notice_verified_at)`;
