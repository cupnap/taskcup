import { Inject, Injectable } from '@nestjs/common';
import { Database } from '../../../core';
import { Retention } from '../../../core/retention';

@Injectable()
export class MailInboxRetention extends Retention {
  constructor(@Inject(Database) private readonly db: Database) { super(); }

  async purge() {
    const [logs, receipts] = await this.db.transaction(async ({client}) => {
      const logs = await client.query(`DELETE FROM mail_inbox_logs WHERE id IN
          (SELECT id FROM mail_inbox_logs WHERE at<clock_timestamp()-interval '90 days' ORDER BY at LIMIT 1000)`);
      const receipts = await client.query(`DELETE FROM mail_inbox_receipts WHERE (handler_id,inbox_version,uid_validity,uid) IN (
        SELECT r.handler_id,r.inbox_version,r.uid_validity,r.uid
        FROM mail_inbox_receipts r JOIN mail_inbox_handlers h ON h.id=r.handler_id
        WHERE r.at<clock_timestamp()-interval '90 days'
          AND (r.inbox_version<>h.inbox_version OR r.uid_validity<>h.uid_validity OR r.uid<=h.acknowledged_uid)
        ORDER BY r.at LIMIT 1000)`);
      return [logs.rowCount ?? 0, receipts.rowCount ?? 0];
    });
    return Math.max(logs, receipts);
  }
}
