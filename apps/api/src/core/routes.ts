import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { SetMetadata, type INestApplicationContext } from '@nestjs/common';
import { DiscoveryService, MetadataScanner } from '@nestjs/core';
import type { ZodType, ZodTypeAny } from 'zod';
import { idSchema, actionRules, visitorActions, visitorCanWrite, type Action } from '@taskcup/shared';
import type { PoolClient } from 'pg';

type ScopeDatabase = {pool:Pick<PoolClient,'query'>};

const ACCESS = 'taskcup:access';
const SESSION_ONLY = 'taskcup:session-only';
export const SessionOnly = () => SetMetadata(SESSION_ONLY, true);
export function isSessionOnly(handler: Function, controller: Function) {
  return Reflect.getMetadata(SESSION_ONLY, handler) === true || Reflect.getMetadata(SESSION_ONLY, controller) === true;
}
const VISITOR_WRITE = 'taskcup:visitor-write';
export const VisitorWrite = () => SetMetadata(VISITOR_WRITE, true);
export function allowsVisitor(handler: Function, controller: Function, action: Action, method: string) {
  if (isSessionOnly(handler, controller) || !visitorActions.includes(action)) return false;
  return ['GET','HEAD','OPTIONS'].includes(method) || (method === 'POST' && visitorCanWrite(action) && Reflect.getMetadata(VISITOR_WRITE, handler) === true);
}
// A DCR handler can also take an anonymous, cookie-free request and apply its
// registration policy. All credentialed requests still require oauth.register.
const ANONYMOUS_REGISTRATION = Symbol('Anonymous OAuth client registration');
export const AllowAnonymousRegistration = () => SetMetadata(ANONYMOUS_REGISTRATION, true);
export function allowsAnonymousRegistration(handler: Function) {
  return Reflect.getOwnMetadata(ANONYMOUS_REGISTRATION,handler) === true;
}
const READ_ONLY = 'taskcup:read-only';
export const ReadOnly = () => SetMetadata(READ_ONLY, true);
export function isReadOnlyRoute(handler: Function) {
  return Reflect.getMetadata(READ_ONLY, handler) === true;
}
export const anyProject = Symbol('any project');
type ResolvedScope = string | {projectId:string; issueId:string; inactive?:true} | null;
type ScopeResolver<T = string> = (
  id: T,
  db: ScopeDatabase,
) => Promise<ResolvedScope> | ResolvedScope;
const scopes = new Map<
  string,
  (value: unknown, db: ScopeDatabase) => ReturnType<ScopeResolver>
>();
const parameterSchemas = new Map<string, ZodTypeAny>();
export function projectParameterSchema(parameter: string) {
  return parameterSchemas.get(parameter);
}
const UNSCOPED = 'taskcup:unscoped';
export const UnscopedParams = (...names: string[]) =>
  SetMetadata(UNSCOPED, names);

// Each resource module registers its route parameter and project lookup at load time.
export function registerProjectScope(
  parameter: string,
  resolve: ScopeResolver,
): () => boolean;
export function registerProjectScope<T>(
  parameter: string,
  resolve: ScopeResolver<T>,
  validator: ZodType<T>,
): () => boolean;
export function registerProjectScope<T>(
  parameter: string,
  ...entry:
    | [ScopeResolver]
    | [ScopeResolver<T>, ZodType<T>]
) {
  if (scopes.has(parameter))
    throw new Error('Duplicate scope parameter ' + parameter);
  scopes.set(parameter, (value, db) =>
    entry.length === 1
      ? entry[0](idSchema.parse(value), db)
      : entry[0](entry[1].parse(value), db),
  );
  parameterSchemas.set(parameter,entry[1] ?? idSchema);
  return () => {
    parameterSchemas.delete(parameter);
    return scopes.delete(parameter);
  };
}
export function projectScopeResolver(parameter: string) {
  return scopes.get(parameter);
}

export type Access =
  | { public: true; signed?: true; anonymous?: true }
  | { action: Action; projectParam?: string | typeof anyProject };
export const Public = (options?: {anonymous: true}) =>
  SetMetadata(ACCESS, { public: true, ...options } satisfies Access);
// Only use on endpoints that authenticate the exact request in their handler.
export const SignedPublic = () =>
  SetMetadata(ACCESS, { public: true, signed: true } satisfies Access);
export const Require = (
  action: Action,
  projectParam?: string | typeof anyProject,
) => SetMetadata(ACCESS, { action, projectParam } satisfies Access);
export function routeAccess(
  handler: Function,
  controller: Function,
): Access | undefined {
  return (
    Reflect.getMetadata(ACCESS, handler) ??
    Reflect.getMetadata(ACCESS, controller)
  );
}

function validPolicy(
  policy: Access | undefined,
  params: string[],
  unscoped: string[],
) {
  if (!policy) return false;
  if (params.some((name) => !scopes.has(name) && !unscoped.includes(name)))
    return false;
  const scoped = params.filter((name) => scopes.has(name));
  if ('public' in policy)
    return scoped.length === 0 && Object.keys(policy).every((key) => key === 'public' || key === 'signed' || key === 'anonymous');
  const rule = actionRules[policy.action];
  if (rule.scope === 'global')
    // A system administrator may target project configuration without a project
    // role. The handler must expressly declare the project ID as an input.
    return policy.projectParam === undefined &&
      scoped.every(name => name === 'projectId' && rule.sysadmin && unscoped.includes(name));
  if (policy.projectParam === anyProject) return scoped.length === 0;
  return !!policy.projectParam && scoped.includes(policy.projectParam);
}
function paths(target: Function): string[] {
  const path: string | string[] =
    Reflect.getMetadata(PATH_METADATA, target) ?? '';
  return Array.isArray(path) ? path : [path];
}
export function unprotectedRoutes(app: INestApplicationContext): string[] {
  const missing: string[] = [];
  const scanner = new MetadataScanner();
  for (const { instance, metatype } of app
    .get(DiscoveryService)
    .getControllers()) {
    if (!instance || !metatype) continue;
    const prototype = Object.getPrototypeOf(instance);
    for (const name of scanner.getAllMethodNames(prototype)) {
      const handler = prototype[name];
      if (!Reflect.hasMetadata(METHOD_METADATA, handler)) continue;
      const policy = routeAccess(handler, metatype);
      const invalid = paths(metatype).some((prefix) =>
        paths(handler).some((path) => {
          const params = [...(prefix + '/' + path).matchAll(/:(\w+)/g)].map(
            (match) => match[1]!,
          );
          return !validPolicy(
            policy,
            params,
            Reflect.getMetadata(UNSCOPED, handler) ?? [],
          );
        }),
      );
      if (invalid) missing.push(metatype.name + '.' + name);
    }
  }
  return missing;
}
