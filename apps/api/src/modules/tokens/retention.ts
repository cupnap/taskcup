import { Inject, Injectable } from '@nestjs/common';
import { Database } from '../../core';
import { Retention } from '../../core/retention';
import { positiveSetting } from '../../core/token-admission';

@Injectable()
export class TokenRetention extends Retention {
  private readonly days = positiveSetting('TOKEN_RETENTION_DAYS',180);

  constructor(@Inject(Database) private readonly db: Database) { super(); }

  async purge() {
    const {rowCount} = await this.db.pool.query(
      `WITH expired AS (
         SELECT id FROM api_tokens
         WHERE least(expires_at,revoked_at) < statement_timestamp()-$1*interval '1 day'
         ORDER BY least(expires_at,revoked_at),id LIMIT 1000 FOR UPDATE SKIP LOCKED
       )
       DELETE FROM api_tokens t USING expired WHERE t.id=expired.id`,[this.days],
    );
    return rowCount;
  }
}
