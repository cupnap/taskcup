import {Inject, Injectable, type CanActivate, type ExecutionContext} from '@nestjs/common';
import {actionRules, projectUpdateAction, tokenAllows, type Action, type Actor} from '@taskcup/shared';
import type {Request} from 'express';
import {AccessService, adminVerificationEndpoint, sessionCookie, type ActorRequest} from './access';
import {projectReadActions} from './access-project-grants';
import {apiLimitHeaders, apiLimitRejected, estimatedReadWork, isApiLimitRecovery, issueWriteActions, pageReadWork} from './api-admission';
import {clientAddress, fromTrustedProxy} from './client-address';
import {isJiraTokenRoute, jiraBasicCredentials, jiraTokenChallenge} from './compatibility-auth';
import {Database} from './database';
import {ApiError, resourceNotFound} from './errors';
import {healthProbe} from './health-probe';
import {loginIpMode, type LoginRequest} from './login-admission';
import {oauthResourceCors} from './oauth-cors';
import {issuer, mcpResource} from './oauth-resources';
import {readAuthenticatedDocumentBody} from './request-body';
import {demoMode} from './demo-mode';
import {demoCredential, DemoRequestLimited} from './demo-request-admission';
import {demoRoute} from './demo-routes';
import {preferredRequestLocale} from './request-locale';
import {isVersionedRestRoute, nativeRestOperation, restNotFound} from './rest-api';
import {allowsAnonymousRegistration, allowsVisitor, anyProject, isSessionOnly, isReadOnlyRoute, projectScopeResolver, routeAccess} from './routes';

function frontendNetworkProbe(request:Request) {
  return request.get('x-taskcup-network-probe')==='1' && (
    (request.method==='HEAD' && request.path==='/api/status') ||
    (request.method==='GET' && request.path==='/api/policies/admission')
  );
}

@Injectable()
export class AccessGuard implements CanActivate {
  constructor(@Inject(AccessService) private readonly access: AccessService, @Inject(Database) private readonly db:Database) {}
  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<ActorRequest & LoginRequest>();
    if (!demoMode()) return this.authorizeRequest(context,request,false);
    const route = demoRoute(request.method,request.route?.path);
    if (!route) throw new ApiError(403,'FORBIDDEN','Permission denied');
    const key = demoCredential(request.get('cookie'));
    try {
      const uncheckedWrite = route==='write' && key && !this.access.demoRequests!.chargeWrite(key) ? key : undefined;
      if ((key || route==='public') && !healthProbe(request.method,request.path) &&
          !(frontendNetworkProbe(request) && await fromTrustedProxy(request))) {
        const release = await this.access.demoRequests!.acquire(request,key);
        request.releaseDemoRequest = () => {
          request.releaseDemoRequest = undefined;
          release();
        };
      }
      return await this.authorizeRequest(context,request,true,uncheckedWrite);
    } catch (error) {
      request.releaseDemoRequest?.();
      if (error instanceof DemoRequestLimited) error.headers(request.res);
      throw error;
    }
  }

  private async authorizeRequest(context: ExecutionContext, request: ActorRequest & LoginRequest, demo: boolean, writeKey?: string) {
    const handler = context.getHandler();
    if (request.res?.locals.nativeRestExtension && !nativeRestOperation(handler,context.getClass())) throw restNotFound();
    oauthResourceCors(request,handler,context.getClass());
    const policy = routeAccess(handler, context.getClass());
    if (policy && 'public' in policy && healthProbe(request.method,request.path)) return true;
    const plugin = request.get('x-taskcup-plugin');
    if (plugin !== undefined && (request.get('authorization') !== undefined || !policy || 'public' in policy))
      throw new ApiError(403,'FORBIDDEN','Plugin requests require a protected session route');
    let address:Promise<string>|undefined;
    const ipAddress=()=>address ??= clientAddress(request);
    const safeMethod = ['GET', 'HEAD', 'OPTIONS'].includes(request.method);
    const cookie = request.get('cookie');
    const admitAddress=(publicRead=false)=>demo ? Promise.resolve() : this.access.apiAdmission.acquireIp(
      ipAddress,request.res,
      publicRead && safeMethod && cookie ? async()=>!!(await this.access.authenticate(cookie,false)) : undefined,
    );
    // Status can use cached network admission when the database is unavailable.
    // Trusted frontend probes also leave the caller's API budget intact.
    if (policy && 'public' in policy && (policy.signed || request.res?.locals.statusPolicyUnavailable===true ||
      frontendNetworkProbe(request) && await fromTrustedProxy(request))) {
      if (policy.signed && loginIpMode(handler)==='credential') request.admitLoginIp=admitAddress;
      return true;
    }
    if (policy && 'public' in policy && policy.anonymous) {
      await admitAddress(true);
      return true;
    }
    const readOnly = safeMethod || isReadOnlyRoute(handler);
    const header = request.get('authorization');
    const jira = isJiraTokenRoute(handler,context.getClass());
    const jiraBasic = !!header && /^Basic(?:[ \t]|$)/i.test(header) && /^\/rest\/api\/3(?:\/|$)/i.test(request.path);
    const basic = (jira || jiraBasic) && header ? jiraBasicCredentials(header) : undefined;
    const authorization = basic?.bearer ?? (header && /^Bearer(?:[ \t]|$)/i.test(header) ? header : undefined);
    const mcpTransport=/^\/mcp\/?$/i.test(request.path);
    const requireBearer=()=>{
      const metadata=issuer()+'/.well-known/oauth-protected-resource/'+(mcpTransport?'mcp':'api');
      request.res?.setHeader('WWW-Authenticate',jira || jiraBasic ? jiraTokenChallenge :
        (mcpTransport && request.res.locals.mcpChallenge) || 'Bearer resource_metadata="'+metadata+'"');
      return new ApiError(401,'UNAUTHENTICATED','Sign in required');
    };
    // The MCP client's initial POST discovers the authorization server before it has a bearer.
    if (!authorization && (jira || jiraBasic || (mcpTransport && policy && 'action' in policy))) {
      await admitAddress();
      throw requireBearer();
    }
    if (authorization !== undefined && cookie !== undefined)
      throw new ApiError(400, 'INVALID_INPUT', 'Choose one authentication method');
    // DCR accepts a credential-free client, or a personal bearer through the normal
    // permission checks below. A browser session never authenticates registration.
    if (policy && 'action' in policy && policy.action==='oauth.register' && allowsAnonymousRegistration(handler)) {
      if (cookie!==undefined || plugin!==undefined) throw new ApiError(403,'FORBIDDEN','Cookie registration is unavailable');
      if (!authorization) {
        await admitAddress();
        if (header===undefined) return true;
        throw requireBearer();
      }
    }
    if (!safeMethod && authorization === undefined) {
      if (
        request.get('origin') !==
          (process.env.APP_ORIGIN ?? 'http://localhost:5173') ||
        request.get('x-taskcup-request') !== '1'
      )
        throw new ApiError(
          403,
          'CSRF_REJECTED',
          'Request origin or CSRF header is invalid',
        );
    }
    if (!policy)
      throw new ApiError(403, 'FORBIDDEN', 'Missing access declaration');
    if ('public' in policy && authorization === undefined) {
      const loginIp=loginIpMode(handler);
      if (loginIp==='credential') request.admitLoginIp=admitAddress;
      else if (loginIp!=='bootstrap') await admitAddress(true);
      return true;
    }
    const ip = authorization === undefined ? undefined : await ipAddress();
    const active = request.get('x-taskcup-background') !== '1';
    const authenticate = (activity = false) => basic ? this.access.authenticateJiraBasic(basic,ip!) : plugin !== undefined
      ? this.access.authenticatePlugin(cookie,plugin,request.get('x-taskcup-plugin-grant'),activity)
      : authorization === undefined ? this.access.authenticate(cookie, activity) : this.access.authenticateBearer(authorization,ip!,mcpTransport?mcpResource():undefined);
    let actor = await authenticate(active);
    if (!actor) {
      await admitAddress();
      if (!cookie?.split(';').some(part=>part.trim().startsWith(sessionCookie+'=')) &&
          header === undefined && plugin === undefined && !('public' in policy) &&
          allowsVisitor(handler,context.getClass(),policy.action,request.method)) actor=await this.access.authenticateVisitor();
    }
    if (!actor) {
      if ('action' in policy && !isSessionOnly(handler,context.getClass()) && actionRules[policy.action].tokenScope) throw requireBearer();
      throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in required');
    }
    if (actor.token) {
      const credential = actor.token.id;
      const admission = await this.access.tokenAdmission.acquire(credential,actor.token.pluginInstallationId,actor.token.oauthGrantId);
      if (admission.waited) {
        actor = await authenticate();
        if (actor?.token?.id !== credential) throw requireBearer();
      }
      if (admission.retryAfter !== undefined) {
        apiLimitRejected(request.res,admission,'taskcup-token-based',admission.retryAfter,admission.reset);
      }
      apiLimitHeaders(request.res,admission);
    }
    if (actor.token && (isSessionOnly(handler, context.getClass()) || ('public' in policy && !readOnly)))
      throw new ApiError(403, 'FORBIDDEN', 'Session required');
    if ('public' in policy) return true;
    if (writeKey) this.access.demoRequests!.chargeWrite(writeKey);
    const controller = context.getClass();
    const issueId = await this.authorize(request,actor,policy,handler,controller,readOnly,active);
    const revalidate = async () => {
      const current = actor.anonymous ? await this.access.authenticateVisitor() : await authenticate();
      if (!current || current.id!==actor.id || current.token?.id!==actor.token?.id || current.sessionId!==actor.sessionId) {
        if (actor.token) throw requireBearer();
        throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
      }
      const freshIssue = await this.authorize(request,current,policy,handler,controller,readOnly,false);
      if (freshIssue!==issueId) throw resourceNotFound();
    };
    const body = readAuthenticatedDocumentBody(handler,request);
    if (body) {
      await body;
      await revalidate();
    }
    await this.admitRequest(request,policy.action,handler,controller,readOnly,issueId,revalidate);
    return true;
  }

  private async admitRequest(request: ActorRequest, action: Action, handler: Function, controller: Function,
    readOnly: boolean, issueId: string | undefined, revalidate: () => Promise<void>,
  ) {
    const subject = request.actor;
    const template: unknown = request.route?.path;
    const method = request.method==='HEAD' ? 'GET' : request.method;
    const endpoint = method + ' ' + (typeof template==='string' ? template : controller.name+'.'+handler.name);
    const recovery = subject.sysadmin && !subject.token && (action==='mfa.admin.verify' || isApiLimitRecovery(handler) ||
      action==='account.self' && /^\/api\/profile(?:\/|$)/.test(request.path));
    let writeIssue:string|undefined;
    const chargeIssue=async()=>{
      if (issueId && await this.mayChargeIssue(request,action,handler,issueId)) writeIssue=issueId;
      return writeIssue;
    };
    const jiraCompatibility=!request.res?.locals.nativeRestExtension &&
      (isJiraTokenRoute(handler,controller) || isVersionedRestRoute(request.path.slice(1).toLowerCase()));
    request.chargeReadQuota = await this.access.apiAdmission.acquire(subject,action,{
      endpoint,readOnly,issueId:chargeIssue,response:request.res,recovery,jiraCompatibility,
      estimateWork:()=>estimatedReadWork(handler)?.(request) ?? pageReadWork(request.query.limit ?? request.body?.limit),
    },async ()=>{
      await revalidate();
      if (writeIssue && !await this.mayChargeIssue(request,action,handler,writeIssue))
        throw new ApiError(403,'FORBIDDEN','Permission denied');
    });
  }

  private async mayChargeIssue(request:ActorRequest,action:Action,handler:Function,issueId:string) {
    const resolve = issueWriteActions(handler);
    if (!resolve) return actionRules[action].scope==='project' && !projectReadActions.has(action);
    if (!request.scope) return false;
    const actions = await resolve({request,issueId,actorId:request.actor.id,connection:this.db.pool});
    if (!actions.length) return false;
    const scope = {...request.scope,issueId};
    for (const required of actions) {
      if (required!==action && !await this.access.can(request.actor,required,scope,undefined,'write')) return false;
    }
    return true;
  }

  private async authorize(
    request:ActorRequest, actor:Actor, policy:Extract<NonNullable<ReturnType<typeof routeAccess>>,{action:Action}>,
    handler:Function, controller:Function, readOnly:boolean, activity:boolean,
  ) {
    if (!/^\/mcp\/?$/i.test(request.path) && (actor.token || actor.anonymous)) {
      request.res?.vary('Accept-Language');
      actor.language = preferredRequestLocale(request,actor.language);
    }
    if (actor.language) request.res?.setHeader('Content-Language',actor.language);
    request.actor = actor;
    if (typeof policy.projectParam !== 'string' && !tokenAllows(actor, policy.action, !readOnly))
      throw new ApiError(403, 'FORBIDDEN', 'Token scope does not permit this action');
    if (policy.projectParam === anyProject) {
      if (await this.access.canInAnyProject(actor, policy.action, readOnly ? 'read' : 'action')) return;
    } else if (policy.projectParam) {
      const scope = await this.access.resolveScope(
        policy.projectParam,
        request.params[policy.projectParam],
      );
      request.scope = scope;
      let issueId = scope.issueId;
      for (const [param, value] of Object.entries(request.params)) {
        if (param === policy.projectParam || !projectScopeResolver(param))
          continue;
        const resource = await this.access.resolveScope(param, value);
        if (resource.projectId !== scope.projectId)
          throw resourceNotFound();
        if (resource.issueId) {
          await this.access.requireProject(
            actor,
            'issue.view',
            scope.projectId,
            undefined,
            resource.issueId,
          );
          issueId ??= resource.issueId;
        }
      }
      await this.access.requireProject(
        actor,
        policy.action === 'project.update' ? projectUpdateAction(request.body) : policy.action,
        scope.projectId,
        undefined,
        issueId,
        readOnly ? 'read' : 'write',
        scope.inactive,
      );
      await this.access.verifyAdminAction(actor, policy.action, {activity, readOnly});
      return issueId;
    } else if (await this.access.can(actor, policy.action)) {
      if (!Reflect.getMetadata(adminVerificationEndpoint, handler) &&
          !Reflect.getMetadata(adminVerificationEndpoint, controller))
        await this.access.verifyAdminAction(actor, policy.action, {activity, readOnly});
      return;
    }
    throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
  }
}
