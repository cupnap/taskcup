import {Inject, Injectable} from '@nestjs/common';
import {setTimeout as delay} from 'node:timers/promises';
import {captchaSchema} from '@taskcup/shared';
import {z} from 'zod';
import {ApiError, Database, parse, tokenHash, type ActorRequest} from '../../core';
import {Retention} from '../../core/retention';
import {clientAddress} from '../../core/client-address';
import {consumeLoginProof, issueLoginProof, loginProofBaseBits} from '../auth';

export const visitorChallengeRequest = z.object({}).strict();
const solution = z.object({captcha:captchaSchema.optional()});
const maxAttempts = 60;
const maxWaitMs = 1000;

@Injectable()
export class VisitorWrites extends Retention {
  constructor(@Inject(Database) private readonly db: Database) { super(); }

  async purge() {
    const expired = await this.db.pool.query(`
      WITH old AS (
        SELECT bucket FROM login_limits WHERE expires_at<=statement_timestamp()
          AND (starts_with(bucket,'visitor:') OR starts_with(bucket,'captcha:visitor:'))
        ORDER BY expires_at,bucket LIMIT 1000 FOR UPDATE SKIP LOCKED
      ) DELETE FROM login_limits b USING old WHERE b.bucket=old.bucket`);
    return expired.rowCount;
  }

  private async binding(request: ActorRequest) {
    const scope = request.scope!;
    const bucket = scope.issueId ? 'comment:' + scope.issueId : 'create:' + scope.projectId;
    return {bucket, address:'visitor:' + tokenHash(await clientAddress(request))};
  }

  async challenge(request: ActorRequest, body: unknown) {
    parse(visitorChallengeRequest, body);
    return issueLoginProof(this.db, await this.binding(request));
  }

  async admit(request: ActorRequest, body: unknown) {
    if (!request.actor.anonymous) return;
    const binding = await this.binding(request);
    const deadline = performance.now() + maxWaitMs;
    for (;;) {
      const remainingMs = await this.reserve(binding.address);
      if (!remainingMs) break;
      const waitMs = Math.min(remainingMs, deadline - performance.now());
      if (waitMs <= 0) {
        request.res?.setHeader('Retry-After', Math.ceil(remainingMs / 1000));
        throw new ApiError(429, 'RATE_LIMITED', 'Anonymous posting limit reached');
      }
      await delay(Math.ceil(waitMs));
    }
    const {captcha} = parse(solution, body);
    if (!await consumeLoginProof(this.db.pool, binding, loginProofBaseBits, captcha))
      throw new ApiError(400, 'CAPTCHA_REQUIRED', 'Complete the verification challenge before posting');
  }

  private async reserve(address: string) {
    // Account for unsuccessful attempts as well. The upsert serializes admission across replicas.
    const {rows:[row]} = await this.db.pool.query<{wait_ms:number}>(`
      INSERT INTO login_limits AS b (bucket,attempts,expires_at)
      VALUES ($1,1,statement_timestamp()+interval '1 minute')
      ON CONFLICT (bucket) DO UPDATE SET
        attempts=CASE WHEN b.expires_at<=statement_timestamp() THEN 1 ELSE least(b.attempts+1,$2::int+1) END,
        expires_at=CASE WHEN b.expires_at<=statement_timestamp() THEN excluded.expires_at ELSE b.expires_at END
      RETURNING CASE WHEN attempts<=$2 THEN 0
        ELSE greatest(1,ceil(extract(epoch FROM expires_at-statement_timestamp())*1000)::int) END AS wait_ms`,
    [address,maxAttempts]);
    return row!.wait_ms;
  }
}
