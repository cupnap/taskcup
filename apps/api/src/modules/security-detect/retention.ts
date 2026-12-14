import {Inject,Injectable} from '@nestjs/common';
import {Database} from '../../core';
import {Retention} from '../../core/retention';
import {positiveSetting} from '../../core/token-admission';
import {releaseIdleScanOwners} from './scan-queue';

@Injectable()
export class SecurityDetectRetention extends Retention {
  private readonly alertDays=positiveSetting('SECURITY_DETECT_RETENTION_DAYS',180);

  constructor(@Inject(Database) private readonly db:Database) { super(); }

  async purge() {
    let maximum=0;
    for (const [table,time,days] of [
      ['security_detect_content','created_at',14],
      ['security_detect_signals','at',14],
      ['security_detect_alerts','updated_at',this.alertDays],
      ['security_detect_dlp_findings','at',this.alertDays],
      ['security_detect_sign_in_history','last_seen_at',this.alertDays],
      ['security_detect_mail_budget','hour',2],
      ['security_detect_ocr_usage','day',2],
      ['security_detect_ocr_reservations','expires_at',0],
      ['security_detect_sign_in_locations','at',this.alertDays],
      ['security_detect_retroscans','updated_at',this.alertDays],
    ] as const) {
      const {rowCount} = await this.db.pool.query(`WITH expired AS (
         SELECT id FROM ${table} WHERE ${time}<statement_timestamp()-$1::integer*interval '1 day'
         ORDER BY ${time},id LIMIT 1000 FOR UPDATE SKIP LOCKED
       ) DELETE FROM ${table} row USING expired WHERE row.id=expired.id`,[days]);
      maximum=Math.max(maximum,rowCount ?? 0);
    }
    const {rowCount:retroscanRows} = await this.db.pool.query(`WITH abandoned AS (
        SELECT a.retroscan_id,a.attachment_id FROM security_detect_retroscan_attachments a
        WHERE NOT EXISTS (SELECT FROM security_detect_retroscans r WHERE r.id=a.retroscan_id AND r.state IN ('queued','running'))
        ORDER BY a.retroscan_id,a.attachment_id LIMIT 1000 FOR UPDATE OF a SKIP LOCKED
      ) DELETE FROM security_detect_retroscan_attachments a USING abandoned b
        WHERE a.retroscan_id=b.retroscan_id AND a.attachment_id=b.attachment_id`);
    maximum=Math.max(maximum,retroscanRows ?? 0);
    // Projects without queued scans leave the turn order; a queued scan never waits without an owner.
    maximum=Math.max(maximum,await this.db.transaction(({client})=>releaseIdleScanOwners(client)));
    await this.db.pool.query(`INSERT INTO security_detect_scan_owners(project_id)
      SELECT DISTINCT s.project_id FROM security_detect_attachment_scans s WHERE s.status='queued'
        AND NOT EXISTS (SELECT FROM security_detect_scan_owners o WHERE o.project_id=s.project_id)
      ON CONFLICT DO NOTHING`);
    // A scan mark lives as long as its attachment; the record of a file deleted before its scan lives like an alert.
    const {rowCount} = await this.db.pool.query(`WITH orphaned AS (
        SELECT s.attachment_id FROM security_detect_attachment_scans s
        WHERE s.status<>'queued' AND NOT EXISTS(SELECT FROM issue_attachments a WHERE a.id=s.attachment_id)
          AND (s.reason IS DISTINCT FROM 'deleted' OR s.updated_at<statement_timestamp()-$1::integer*interval '1 day')
        ORDER BY s.updated_at,s.id LIMIT 1000 FOR UPDATE OF s SKIP LOCKED
      ) DELETE FROM security_detect_attachment_scans s USING orphaned o WHERE s.attachment_id=o.attachment_id`,[this.alertDays]);
    return Math.max(maximum,rowCount ?? 0);
  }
}
