import {hash} from 'node:crypto';
import {SetMetadata} from '@nestjs/common';
import type {Request} from 'express';
import type {Pool} from 'pg';
import {addressBudgetKey, clientAddress} from './client-address';
import {ApiError} from './errors';

const loginIpAdmission = Symbol('Login IP admission');

// Bootstrap endpoints provide public settings or use their own proof budget.
// Credential endpoints can recover only by authenticating an administrator.
export const LoginIpAdmission = (mode:'bootstrap'|'credential') => SetMetadata(loginIpAdmission,mode);
export function loginIpMode(handler:Function):'bootstrap'|'credential'|undefined {
  return Reflect.getOwnMetadata(loginIpAdmission,handler);
}

export type LoginRequest = Request & { admitLoginIp?:()=>Promise<void> };

export function loginAddressHash(address:string) {
  return hash('sha256',addressBudgetKey(address,64));
}

// A sign-in step outside the API IP rule spends its own fixed budget per network.
export async function admitLoginStep(pool:Pick<Pool,'query'>, request:Request, step:string, limit:number,
  message = 'Too many sign-in attempts',
) {
  const {rows:[budget]} = await pool.query<{attempts:number;retry:number}>(`
    INSERT INTO login_limits(bucket,attempts,expires_at) VALUES($1,1,statement_timestamp()+interval '5 minutes')
    ON CONFLICT(bucket) DO UPDATE SET attempts=CASE WHEN login_limits.expires_at <= now() THEN 1
      ELSE least(login_limits.attempts+1,$2::int+1) END,
      expires_at=CASE WHEN login_limits.expires_at<=now() THEN excluded.expires_at ELSE login_limits.expires_at END
    RETURNING attempts,ceil(extract(epoch FROM expires_at-statement_timestamp()))::int AS retry`,
  [step+':'+loginAddressHash(await clientAddress(request)),limit]);
  if (budget!.attempts<=limit) return;
  request.res?.setHeader('Retry-After',String(Math.max(1,budget!.retry)));
  throw new ApiError(429,'RATE_LIMITED',message);
}

export async function recoverLoginIp<T>(request:LoginRequest, login:(limited:ApiError|undefined)=>Promise<T>) {
  let limited:ApiError|undefined;
  try {
    await request.admitLoginIp?.();
  } catch (error) {
    if (!(error instanceof ApiError) || error.getStatus()!==429) throw error;
    limited=error;
  }
  let denied=false;
  try {
    return await login(limited);
  } catch (error) {
    // The response to a failed proof must not depend on the claimed identity.
    if (limited && (error===limited || error instanceof ApiError && [401,404].includes(error.getStatus()))) {
      denied=true;
      throw limited;
    }
    throw error;
  } finally {
    if (limited && !denied) {
      for (const header of ['Retry-After','RateLimit-Reason','X-RateLimit-Limit','X-RateLimit-Remaining','X-RateLimit-NearLimit','X-RateLimit-Reset'])
        request.res?.removeHeader(header);
    }
  }
}
