import {Inject,Injectable,Logger} from '@nestjs/common';
import type {ChatProvider} from '@taskcup/shared';
import {Database} from '../../core';
import {ChatRateDeferredError,ChatRateLimitError} from './transport';

@Injectable()
export class ChatProviderRateLimit {
  private readonly logger=new Logger(ChatProviderRateLimit.name);
  constructor(@Inject(Database) private readonly db:Database) {}

  async run<T>(provider:ChatProvider,scope:string,method:string,request:()=>Promise<T>):Promise<T> {
    // Serialize the method across replicas without keeping a connection during the HTTP request.
    const key=[provider,scope,method];
    const {rows:[slot]}=await this.db.pool.query<{lease:string}>(`
      INSERT INTO chat_provider_rate_limits AS r(provider,scope,method,lease,busy_until)
      VALUES($1,$2,$3,gen_random_uuid(),clock_timestamp()+interval '45 seconds')
      ON CONFLICT(provider,scope,method) DO UPDATE SET lease=excluded.lease,busy_until=excluded.busy_until
        WHERE r.busy_until<=clock_timestamp() AND r.blocked_until<=clock_timestamp()
      RETURNING lease`,key);
    if (!slot) {
      const {rows:[blocked]}=await this.db.pool.query<{seconds:number}>(`
        SELECT CASE WHEN blocked_until>statement_timestamp()
          THEN greatest(1,extract(epoch FROM blocked_until-statement_timestamp()))::float ELSE 1 END AS seconds
        FROM chat_provider_rate_limits WHERE provider=$1 AND scope=$2 AND method=$3`,key);
      throw new ChatRateDeferredError(blocked?.seconds??1);
    }
    let delay=0;
    try {
      return await request();
    } catch (error) {
      if (error instanceof ChatRateLimitError) delay=error.retryAfter;
      throw error;
    } finally {
      await this.db.pool.query(`UPDATE chat_provider_rate_limits SET lease=NULL,busy_until='-infinity',
        blocked_until=greatest(blocked_until,clock_timestamp()+$5*interval '1 second')
        WHERE provider=$1 AND scope=$2 AND method=$3 AND lease=$4`,[...key,slot.lease,delay])
        .catch(()=>this.logger.warn('Could not release chat provider request slot'));
    }
  }
}
