import {Inject, Injectable} from '@nestjs/common';
import {Database} from '../../core';
import {Retention} from '../../core/retention';

@Injectable()
export class RequestRetention extends Retention {
  constructor(@Inject(Database) private readonly db: Database) {super();}
  async purge() {
    const result = await this.db.pool.query(`
      DELETE FROM access_requests WHERE id IN (
        SELECT id FROM access_requests WHERE created_at<statement_timestamp()-interval '90 days'
        ORDER BY created_at,id LIMIT 1000 FOR UPDATE SKIP LOCKED
      )`);
    return result.rowCount;
  }
}
