import type {CallHandler, ExecutionContext, NestInterceptor} from '@nestjs/common';
import {defer, lastValueFrom} from 'rxjs';
import type {ActorRequest} from './access';
import type {Database} from './database';
import {demoRoute} from './demo-routes';
import {ApiError} from './errors';

export class DemoWrites implements NestInterceptor {
  constructor(private readonly db: Database) {}

  intercept(context: ExecutionContext, next: CallHandler) {
    const req = context.switchToHttp().getRequest<ActorRequest>();
    const release = req.releaseDemoRequest;
    const handle = () => lastValueFrom(next.handle());
    if (demoRoute(req.method, req.route?.path) !== 'write')
      return release ? defer(() => handle().finally(release)) : next.handle();
    return defer(() => this.db.transaction(async ({client}) => {
      // The write and its charge finish before the cleanup worker can claim
      // the visit. Failed writes roll back both together.
      const {rows:[visit]} = await client.query<{writes_left:number}>(`
        SELECT writes_left FROM demo_visits WHERE user_id=$1 AND idle_expires_at>statement_timestamp() FOR UPDATE`,
      [req.actor.id]);
      if (!visit) throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
      if (visit.writes_left === 0) throw new ApiError(429,'DEMO_WRITE_LIMIT','Too Many Requests');
      await client.query('UPDATE demo_visits SET writes_left=writes_left-1 WHERE user_id=$1',[req.actor.id]);
      return handle();
    }).finally(release));
  }
}
