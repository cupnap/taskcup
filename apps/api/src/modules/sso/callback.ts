import {Logger} from '@nestjs/common';
import type {Response} from 'express';
import {ZodError} from 'zod';
import {ApiError} from '../../core';

export const cancelled = () => new ApiError(403,'SSO_CANCELLED','Sign-in was cancelled');
const publicCodes = new Set(['SSO_CANCELLED','SSO_UNAVAILABLE','SSO_SIGNUP_CLOSED','SSO_INVITE_DOMAIN','SSO_REQUIRED']);

export async function ssoCallback(res:Response,complete:()=>Promise<unknown>) {
  res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer'});
  try {
    await complete();
  } catch (error) {
    let code = 'SSO_REJECTED';
    if (error instanceof ApiError) {
      const failure = error.getResponse() as {error:{code:string}};
      if (error.getStatus()===429 && failure.error.code==='RATE_LIMITED') throw error;
      if (publicCodes.has(failure.error.code)) code = failure.error.code;
    } else if (!(error instanceof ZodError)) {
      Logger.error('Could not complete sign-in callback','SSO');
    }
    res.redirect(303,'/login?sso=error&code='+code);
  }
}
