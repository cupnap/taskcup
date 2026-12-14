import {Inject,Injectable} from '@nestjs/common';
import {Database} from '../../core';
import {TransferWorker} from '../../core/transfer-worker';

@Injectable()
export class ZoomExpiry extends TransferWorker {
  constructor(@Inject(Database) private readonly db:Database) {
    super({busyMs:0,idleMs:5000,retryMs:5000});
  }

  protected async transferBatch() {
    const changed=await this.db.pool.query(`UPDATE incident_zoom_meetings SET state='expired',version=version+1 WHERE id IN (
      SELECT id FROM incident_zoom_meetings WHERE state IN ('scheduled','failed') AND remote_id IS NOT NULL AND NOT recording_pending
        AND ((coalesce(confirmed_at,starts_at) AT TIME ZONE 'UTC')+duration*interval '1 minute')<=(statement_timestamp() AT TIME ZONE 'UTC')
      ORDER BY (coalesce(confirmed_at,starts_at) AT TIME ZONE 'UTC')+duration*interval '1 minute',id
      LIMIT 100 FOR UPDATE SKIP LOCKED)`);
    return (changed.rowCount??0)>0;
  }
}
