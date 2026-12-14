import type {PoolClient} from 'pg';

export async function securityAttempt(
  client: Pick<PoolClient,'query'>, bucket: string, max: number, seconds: number,
) {
  const result = await client.query(`INSERT INTO security_verification_limits(bucket,attempts,expires_at)
    VALUES($1,1,clock_timestamp()+$3 * interval '1 second')
    ON CONFLICT(bucket) DO UPDATE SET
      attempts=CASE WHEN security_verification_limits.expires_at<=clock_timestamp()
        THEN 1 ELSE security_verification_limits.attempts+1 END,
      expires_at=CASE WHEN security_verification_limits.expires_at<=clock_timestamp()
        THEN excluded.expires_at ELSE security_verification_limits.expires_at END
    WHERE security_verification_limits.expires_at<=clock_timestamp()
      OR security_verification_limits.attempts<$2
    RETURNING attempts`, [bucket,max,seconds]);
  return !!result.rowCount;
}
