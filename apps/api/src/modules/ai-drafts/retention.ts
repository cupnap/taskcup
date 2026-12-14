import {Inject,Injectable} from '@nestjs/common';
import {Database} from '../../core';
import {Retention} from '../../core/retention';

@Injectable()
export class InsightVisibilityRetention extends Retention {
  constructor(@Inject(Database) private readonly db:Database) {super();}

  async purge() {
    // Expire only after the committed change has been observed for a full insight job lifetime.
    const marked=await this.db.pool.query(`WITH batch AS (
      SELECT project_id,kind,revision FROM ai_insight_visibility_changes
      WHERE purge_after IS NULL ORDER BY revision LIMIT 1000 FOR UPDATE SKIP LOCKED
    ) UPDATE ai_insight_visibility_changes c SET purge_after=statement_timestamp()+interval '24 hours'
      FROM batch b WHERE (c.project_id,c.kind,c.revision)=(b.project_id,b.kind,b.revision)`);
    const expired=await this.db.pool.query(`WITH batch AS (
      SELECT project_id,kind,revision FROM ai_insight_visibility_changes
      WHERE purge_after<=statement_timestamp() ORDER BY purge_after,revision LIMIT 1000 FOR UPDATE SKIP LOCKED
    ) DELETE FROM ai_insight_visibility_changes c
      USING batch b WHERE (c.project_id,c.kind,c.revision)=(b.project_id,b.kind,b.revision)`);
    return Math.max(marked.rowCount??0,expired.rowCount??0);
  }
}
