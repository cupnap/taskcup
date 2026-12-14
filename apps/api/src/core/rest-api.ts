import {
  applyDecorators, Catch, Controller, UseFilters, type ArgumentsHost,
} from '@nestjs/common';
import {HTTP_CODE_METADATA, ROUTE_ARGS_METADATA} from '@nestjs/common/constants';
import {RouteParamtypes} from '@nestjs/common/enums/route-paramtypes.enum';
import type {Response} from 'express';
import {taskcupPipeline, taskcupUnion,taskcupNumber,actionRules, idSchema, issueKeySchema, pageSchema, projectKeySchema, type Page} from '@taskcup/shared';
import {z, type ZodTypeAny} from 'zod';
import {apiMediaKey, apiResponseKey, apiRootServerKey, apiSchemas, ApiRootServer, apiUploadKey} from './api-schema';
import {ApiError, ApiFilter, notFound} from './errors';
import type {ActorRequest} from './access';
import type {Database} from './database';
import {restEntityRef,restId} from './rest-ids';
import {openPageCursor,sealPageCursor} from './pagination';
import {isSessionOnly, registerProjectScope, routeAccess} from './routes';

const restV3 = 'rest/api/3';
const agileV1 = 'rest/agile/1.0';
export const nativeRestPrefix = '/' + restV3 + '/taskcup';

export function isVersionedRestRoute(path: string) {
  return path.startsWith(restV3 + '/') || path.startsWith(agileV1 + '/');
}

export function RestV3(resource: string) {
  return applyDecorators(Controller(resource ? restV3 + '/' + resource : restV3), ApiRootServer());
}

export function AgileV1(resource: string) {
  return applyDecorators(Controller(agileV1 + '/' + resource), ApiRootServer());
}

export const restIssueRef = taskcupUnion([restEntityRef, issueKeySchema]);
export const restProjectRef = taskcupUnion([restEntityRef, taskcupPipeline(z.string().toUpperCase().pipe(projectKeySchema))]);
export const restRevision = z.string().max(128).regex(/^"[\w.:+-]+"$/).optional();
export function verifyRestRevision(expected: string | undefined, current: string | number) {
  if (expected !== undefined && expected !== '"' + current + '"')
    throw new ApiError(409,'CONFLICT','This resource changed since it was read');
}

export const emptyRestQuery = z.object({}).strict();
export const restPageQuery = z.object({
  maxResults: pageSchema.shape.limit,
  nextPageToken: pageSchema.shape.cursor,
  startAt: z.literal('0').optional(),
}).strict();

const maxRestSkip = 100;
export const jiraPageQuery = restPageQuery.extend({
  startAt:taskcupPipeline(z.string().regex(/^\d{1,10}$/).transform(Number)).optional(),
});
export const jiraPageFields = {
  startAt:taskcupNumber().int().nonnegative(),maxResults:taskcupNumber().int().positive(),
  total:taskcupNumber().int().nonnegative().optional(),isLast:z.boolean(),
};

type JiraPageInput = z.output<typeof jiraPageQuery> & {cursor?:string};
type JiraPage<T> = Page<T> & {total?:number};
export async function jiraPage<T>(db:Database, req:ActorRequest, input:JiraPageInput,
  load:(page:{limit:number; cursor?:string; count?:boolean})=>Promise<JiraPage<T>>, count = true, queryKey?:string) {
  const filters = Object.entries(req.query).filter(([key])=>!['maxResults','startAt','cursor','nextPageToken'].includes(key)).sort();
  const context = JSON.stringify(['jira.offset',req.originalUrl.split('?')[0],req.actor.id,req.actor.token?.id,filters,queryKey]);
  if (input.nextPageToken && input.cursor) throw new ApiError(400,'INVALID_INPUT','Supply only one pagination cursor');
  const token = input.nextPageToken ?? input.cursor;
  let startAt = input.startAt ?? 0;
  let cursor:string | undefined;
  let total:number | undefined;
  if (token) {
    const [position,native,firstTotal] = await openPageCursor(db,context,token,3,2);
    if (input.startAt !== undefined && startAt !== Number(position))
      throw new ApiError(400,'INVALID_INPUT','startAt does not match the page cursor');
    startAt = Number(position);
    cursor = native ?? undefined;
    // Keep the initial count while the loader applies current visibility to page rows.
    if (count && firstTotal != null) total = Number(firstTotal);
  } else if (startAt) {
    if (startAt > maxRestSkip)
      throw new ApiError(400,'INVALID_INPUT','startAt exceeds 100. Continue with the next page cursor.');
    const skipped = await load({limit:startAt});
    if (!skipped.nextCursor)
      return {items:[] as T[],nextCursor:null,startAt,maxResults:input.maxResults,total:skipped.items.length,isLast:true};
    cursor = skipped.nextCursor;
  }
  const page = await load({limit:input.maxResults,cursor,...(count && total === undefined && {count})});
  total ??= page.total;
  const nextCursor = page.nextCursor
    ? await sealPageCursor(db,context,[String(startAt + page.items.length),page.nextCursor,total?.toString() ?? null]) : null;
  return {...page,...(total !== undefined && {total}),startAt,maxResults:input.maxResults,nextCursor,isLast:!nextCursor};
}

export function restPageInput(query: z.output<typeof restPageQuery>) {
  return {limit:query.maxResults,cursor:query.nextPageToken};
}

export function restPageSchema(item: ZodTypeAny) {
  return z.object({
    values:z.array(item), maxResults:taskcupNumber().int(), isLast:z.boolean(), nextPageToken:z.string().optional(),
  }).strict();
}

export function restPage<T>(page: Page<T>, maxResults: number) {
  return {values:page.items,maxResults,isLast:!page.nextCursor,...(page.nextCursor && {nextPageToken:page.nextCursor})};
}

export function restItems<T>(page: Page<T>, response: Response) {
  if (page.nextCursor) response.setHeader('X-Next-Page-Token',page.nextCursor);
  return page.items;
}

export {notFound as restNotFound};

@Catch(ApiError)
class RestProjectErrors extends ApiFilter {
  catch(error: ApiError, host: ArgumentsHost) {
    return super.catch(error.getStatus() === 404 ? notFound() : error, host);
  }
}

export const RestProjectScopeErrors = () => UseFilters(RestProjectErrors);

// Native extensions retain the existing guarded operation and its declared JSON contract.
export function nativeRestOperation(handler: Function, controller: Function) {
  if (Reflect.getMetadata(apiRootServerKey,controller) || isSessionOnly(handler,controller)) return false;
  const policy = routeAccess(handler,controller);
  if (!policy || 'public' in policy || !actionRules[policy.action].tokenScope) return false;
  if (![apiResponseKey,apiMediaKey].some(key=>Reflect.hasMetadata(key,handler)) &&
      Reflect.getMetadata(HTTP_CODE_METADATA,handler) !== 204) return false;
  const inputs = apiSchemas(handler);
  const args: Record<string,unknown> = Reflect.getMetadata(ROUTE_ARGS_METADATA,controller,handler.name) ?? {};
  const used = new Set(Object.keys(args).map(key=>Number(key.split(':',1)[0])));
  return (!used.has(RouteParamtypes.BODY) || !!inputs.body || Reflect.hasMetadata(apiUploadKey,handler)) &&
    (!used.has(RouteParamtypes.QUERY) || !!inputs.query);
}

registerProjectScope('projectIdOrKey', async (value, db) => {
  const column = idSchema.safeParse(value).success ? 'id' : restId.safeParse(value).success ? 'rest_id' : 'key';
  const {rows:[project]} = await db.pool.query<{id:string}>(
    'SELECT id FROM projects WHERE ' + column + '=$1', [value],
  );
  return project?.id ?? null;
}, restProjectRef);
