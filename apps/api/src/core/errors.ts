import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  Logger,
} from '@nestjs/common';
import { STATUS_CODES } from 'node:http';
import { resolve, sep } from 'node:path';
import { DatabaseError } from 'pg';
import { validationIssues, type Actor, type AppLocale, type DocumentProblem } from '@taskcup/shared';
import type { Request, Response } from 'express';
import { ZodError, type ZodTypeAny, type output } from 'zod';
import type { DatabaseFailure } from './diagnostics/logging';
import {errorLocale, publicRequestLocale, sessionErrorLocale} from './request-locale';
import type {ActorRequest} from './access';

function apiMessage(source:string, locale:AppLocale | undefined) {
  // Isolated workers serialize ApiError without rendering localized HTTP responses.
  const messages = require('./api-messages') as typeof import('./api-messages');
  return messages.apiMessage(source, locale);
}

export type MessageTemplate = {template: `${string}{value}${string}`; value: string};

function fillMessage(message: string, value: string) {
  return message.replace('{value}', () => value);
}

export class ApiError extends HttpException {
  constructor(
    status: number,
    code: string,
    private readonly text: string | MessageTemplate,
    details?: unknown,
  ) {
    const message = typeof text === 'string' ? text : fillMessage(text.template, text.value);
    super({ error: { code, message, details } }, status);
  }

  withDetails(details: unknown) {
    const {error} = this.getResponse() as {error: {code: string}};
    return new ApiError(this.getStatus(), error.code, this.text, details);
  }

  localized(locale: AppLocale | undefined) {
    const {error} = this.getResponse() as {error: {code: string; message: string; details?: unknown}};
    const message = typeof this.text === 'string' ? apiMessage(this.text, locale)
      : fillMessage(apiMessage(this.text.template, locale), this.text.value);
    return {error: {...error, message}};
  }
}
export function documentInputError(problem: DocumentProblem) {
  return new ApiError(400, 'INVALID_INPUT', problem.limit === 'table' ? 'Table is too large' : problem.message);
}
export const notFound = (resource = 'Resource') => new ApiError(404, 'NOT_FOUND', resource + ' not found');
export const resourceNotFound = () => notFound();
export function parse<S extends ZodTypeAny>(
  schema: S,
  input: unknown,
): output<S> {
  return schema.parse(input) as output<S>;
}
const codes: Record<number, string> = {
  400: 'INVALID_INPUT',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  429: 'RATE_LIMITED',
  503: 'SERVICE_UNAVAILABLE',
};
export function isTransactionConflict(error: unknown) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === '40001' || error.code === '40P01')
  );
}
export function isTransactionTimeout(error: unknown) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === '25P03' || error.code === '25P04')
  );
}
export function statusOf(error: unknown): number {
  if (error instanceof HttpException) return error.getStatus();
  if (typeof error !== 'object' || error === null) return 500;
  for (const status of [
    'status' in error && error.status,
    'statusCode' in error && error.statusCode,
  ]) {
    if (
      typeof status === 'number' &&
      Number.isInteger(status) &&
      status >= 400 &&
      status < 500
    )
      return status;
  }
  if (isTransactionConflict(error)) return 409;
  if (isTransactionTimeout(error)) return 503;
  const code = 'code' in error ? error.code : undefined;
  if (
    typeof code === 'string' &&
    (code.startsWith('08') ||
      [
        '55P03',
        '57014',
        '57P01',
        '57P02',
        '57P03',
        '53300',
        'ECONNREFUSED',
        'EHOSTUNREACH',
        'ENETUNREACH',
        'ECONNRESET',
        'ETIMEDOUT',
        'EAI_AGAIN',
        'ENOTFOUND',
        'EPIPE',
      ].includes(code))
  )
    return 503;
  if (
    error instanceof Error &&
    (/^(Connection terminated|Connection terminated unexpectedly|Connection terminated due to connection timeout|timeout exceeded when trying to connect|Client has encountered a connection error and is not queryable)$/i.test(
      error.message,
    ) ||
      (code === '55000' &&
        error.message.includes('not currently accepting connections')))
  )
    return 503;
  return 500;
}
const workspace = resolve(__dirname,'../../../..') + sep;
const frameLocation = /(?: |\()((?:\/[^():]+|node:internal\/[^():]+):\d+:\d+)\)?$/;
const relativeFrame = /^(?:apps\/api\/|node_modules\/|node:internal\/)[a-zA-Z0-9_./@+\-]+:\d+:\d+$/;

export function errorDiagnostics(error: unknown) {
  if (!(error instanceof Error)) return {};
  const name = Object.getPrototypeOf(error)?.constructor?.name as unknown;
  const header = Error.prototype.toString.call(error);
  const stack = error.stack;
  const frames = typeof stack === 'string' && stack.startsWith(header+'\n')
    ? stack.slice(header.length+1).split('\n',10).flatMap(line => {
        if (!line.startsWith('    at ')) return [];
        const location = frameLocation.exec(line)?.[1];
        if (!location) return [];
        const relative = location.startsWith(workspace) ? location.slice(workspace.length) : location;
        return relativeFrame.test(relative) ? [relative] : [];
      })
    : [];
  return {
    errorClass: typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ? name : 'Error',
    code: error instanceof DatabaseError && /^[A-Z0-9]{5}$/.test(error.code ?? '') ? error.code : undefined,
    frames,
  };
}

function databaseFailureCategory(error: unknown): DatabaseFailure | undefined {
  if (!(error instanceof DatabaseError)) return;
  const code = error.code;
  if (isTransactionConflict(error)) return 'databaseConflict';
  if (isTransactionTimeout(error) || code === '55P03' || code === '57014') return 'databaseTimeout';
  if (code?.startsWith('08') || code === '53300' || code === '57P01' || code === '57P02' || code === '57P03')
    return 'databaseConnection';
}

export function isScimPath(path:string) {
  return /^\/api\/scim\/v2(?:\/|$)/i.test(path);
}

const scimErrorTypes = new Set(['invalidFilter','tooMany','uniqueness','mutability','invalidSyntax','invalidPath',
  'noTarget','invalidValue','invalidVers','sensitive']);
const scimDirectoryConflicts = new Set(['SCIM_UNIQUENESS','DIRECTORY_GROUP_CYCLE','DIRECTORY_GROUP_IN_USE',
  'DIRECTORY_DEACTIVATION_LIMIT']);
export function sendScimError(res:Response,status:number,detail:string,scimType?:string) {
  if (status===401) res.setHeader('WWW-Authenticate','Bearer');
  if (status===503) res.setHeader('Retry-After','1');
  res.status(status).type('application/scim+json').json({
    schemas:['urn:ietf:params:scim:api:messages:2.0:Error'],status:String(status),detail,
    ...(scimType && scimErrorTypes.has(scimType) ? {scimType} : {}),
  });
}

@Catch()
export class ApiFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost): void | Promise<void> {
    const res = host.switchToHttp().getResponse<Response>();
    const req = host.switchToHttp().getRequest<ActorRequest>();
    req.releaseDemoRequest?.();
    if (isScimPath(req.path)) {
      const status = error instanceof ZodError ? 400 : statusOf(error);
      const body = error instanceof ApiError
        ? error.getResponse() as {error:{code:string;message:string;details?:{scimType?:string}}} : undefined;
      const type = body?.error.details?.scimType ?? (status===400 ? 'invalidValue' : undefined);
      const detail = body && (status===400 || status===409 && scimDirectoryConflicts.has(body.error.code))
        ? body.error.message : STATUS_CODES[status] ?? 'Request failed';
      if (status>=500 && status!==503) Logger.error({status,route:'SCIM',...errorDiagnostics(error)},'API');
      sendScimError(res,status,detail,type);
      return;
    }
    const status = error instanceof ZodError ? 400 : statusOf(error);
    if (!req.actor && !req.route && (status === 400 || status === 404 || status === 413))
      return sessionErrorLocale(req).then(locale => this.respond(error, status, locale, req, res));
    if (!req.actor && status < 500)
      return publicRequestLocale(req).then(locale => this.respond(error, status, locale, req, res));
    this.respond(error, status, errorLocale(req), req, res);
  }

  private respond(error: unknown, status: number, locale: AppLocale | undefined,
    req: Request & {actor?: Actor}, res: Response) {
    if (error instanceof ApiError) {
      if (error.getStatus() === 404 && (req.actor?.token || req.actor?.anonymous || req.actor?.guest ||
          req.res?.locals.nativeRestExtension || /^\/rest\/(?:api\/3|agile\/1\.0)(?:\/|$)/i.test(req.path))) {
        res.status(404).json(resourceNotFound().localized(locale));
        return;
      }
      res.status(error.getStatus()).json(error.localized(locale));
      return;
    }
    if (error instanceof ZodError) {
      res.status(400).json({
        error: {
          code: 'INVALID_INPUT',
          message: apiMessage('Invalid input', locale),
          details: validationIssues(error).map(({ code, path }) => ({ code, path })),
        },
      });
      return;
    }
    if (status === 503) res.setHeader('Retry-After', '1');
    const databaseFailure = databaseFailureCategory(error);
    if (databaseFailure || (status >= 500 && status !== 503)) {
      // The registered route template is server metadata. URLs and driver diagnostics
      // can contain credentials or personal data supplied by the caller.
      const route = typeof req.route?.path === 'string' ? req.route.path : 'unmatched route';
      const diagnostic = databaseFailure ? {status,route,databaseFailure} : {status,route,...errorDiagnostics(error)};
      if (status >= 500) Logger.error(diagnostic,'API');
      else Logger.warn(diagnostic,'API');
    }
    res.status(status).json({
      error: {
        code:
          codes[status] ??
          (status < 500 ? 'REQUEST_REJECTED' : 'INTERNAL_ERROR'),
        message: apiMessage(
          status === 503
            ? 'Database temporarily unavailable'
            : status >= 500
              ? 'Internal server error'
              : (STATUS_CODES[status] ?? 'Request failed'),
          locale,
        ),
      },
    });
  }
}
