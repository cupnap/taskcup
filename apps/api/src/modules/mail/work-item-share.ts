import type {PoolClient} from 'pg';
import type {AccessService} from '../../core';
import {currentQueuedActor, type QueuedCredential} from '../../core/queued-actor';
import {selectablePerson} from '../../core/selectable-people';
import {escapeMailHtml as escape, mailHtmlRoot, mailSubject, mailTranslator, type MailLanguage} from './messages';

type Share = {
  issueId: string; projectId: string; key: string; title: string; actorId: string; sender: string;
  credential: QueuedCredential; recipientAdmin: boolean; message: string;
};
export async function readableShare(
  client: Pick<PoolClient,'query'>, access: AccessService, deliveryId: string, recipientId: string, email: string,
) {
  const {rows:[share]} = await client.query<Share>(
    `SELECT i.id AS "issueId",i.project_id AS "projectId",p.key || '-' || i.number AS key,i.title,
      s.actor_id AS "actorId",sender.name AS sender,s.credential,s.message,u.sysadmin AS "recipientAdmin"
     FROM issue_ops_mail_shares s JOIN mail_delivery d ON d.id=s.delivery_id
     JOIN users sender ON sender.id=s.actor_id
     JOIN issues i ON i.id=d.issue_id AND i.project_id=s.project_id AND i.deleted_at IS NULL AND i.archived_at IS NULL
     JOIN projects p ON p.id=i.project_id
     JOIN users u ON u.id=d.user_id AND u.email=$3 AND NOT u.service_account AND ${selectablePerson('u')} AND directory_product_allowed(u)
     JOIN mail_verified_addresses v ON v.user_id=u.id AND v.email=u.email AND s.address_hash=sha256(convert_to(v.email,'UTF8'))
     WHERE d.id=$1 AND d.user_id=$2 FOR SHARE OF u,v`, [deliveryId,recipientId,email],
  );
  if (!share) return;
  const sender = await currentQueuedActor(client,share.actorId,share.projectId,share.credential);
  const scope = {projectId:share.projectId,issueId:share.issueId};
  if (!sender || !await access.can(sender,'issue-ops.share',scope,client,'write')) return;
  if (!await access.can({id:recipientId,sysadmin:share.recipientAdmin,sessionId:''},'issue.view',scope,client)) return;
  return share;
}

export function renderShare({sender,key,title,message}: Share, locale: MailLanguage) {
  const origin = new URL(process.env.APP_ORIGIN ?? 'http://localhost:5173').origin;
  const link = origin + '/browse/' + key;
  const summary = key + ' · ' + title;
  const translate = mailTranslator(locale);
  const subject = translate('share.subject', undefined, {key});
  const heading = translate('share.heading', undefined, {sender});
  return {
    subject: mailSubject(subject),
    text:[heading,summary,message,link].filter(Boolean).join('\n\n'),
    html:`${mailHtmlRoot(locale.language)}<meta charset="utf-8"><h1>${escape(heading)}</h1>
      <p><a href="${escape(link)}">${escape(summary)}</a></p>${message ? '<p style="white-space:pre-wrap">'+escape(message)+'</p>' : ''}</html>`,
  };
}
