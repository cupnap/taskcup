import {Controller, Get, Inject, Injectable, Module,
  type CallHandler, type ExecutionContext, type NestInterceptor} from '@nestjs/common';
import {APP_INTERCEPTOR} from '@nestjs/core';
import {PATH_METADATA} from '@nestjs/common/constants';
import {defer,lastValueFrom} from 'rxjs';
import {actionRules,auditEntrySchema,pageResultSchema,auditQuerySchema,projectUpdateAction,type AuditEntry} from '@taskcup/shared';
import {Database, Require, isReadOnlyRoute, parse, routeAccess, type ActorRequest} from '../../core';
import {auditContext, auditId, clientFamily} from '../../core/audit';
import {clientAddress} from '../../core/client-address';
import {demoMode} from '../../core/demo-mode';
import {ApiQuery,ApiResponse} from '../../core/api-schema';
import {queryPage} from '../../core/pagination';
import {Retention} from '../../core/retention';
import {positiveSetting} from '../../core/token-admission';
import {auditEntries,auditSort,type StoredAuditEntry} from './entries';
import {AuditSettingsController} from './settings';
import {AuditExportController} from './export';
import {AuditSiem,AuditSiemRetention} from './siem';

const fullCoverage = new Set(['issue.create','issue.edit','issue.assign','issue.transition','issue.comment',
  'issue.attach','comment.edit.own','comment.edit.any']);
const factorEvents: Readonly<Record<string,NonNullable<AuditEntry['event']>>> = {
  '/profile/mfa/totp/enable':'totpEnabled',
  '/profile/mfa/totp':'totpDisabled',
  '/profile/mfa/totp/recovery':'recoveryCodesRegenerated',
  '/profile/mfa/passkeys':'passkeyRegistered',
  '/profile/mfa/passkeys/:id':'passkeyRemoved',
  '/admin/security/users/:id/reset-mfa':'factorsReset',
};

@Injectable()
class AuditInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    const req = context.switchToHttp().getRequest<ActorRequest>();
    const handler = context.getHandler();
    const controller = context.getClass();
    const policy = routeAccess(handler,controller);
    if (!req.actor || !policy || 'public' in policy || ['GET','HEAD','OPTIONS'].includes(req.method) || isReadOnlyRoute(handler))
      return next.handle();
    const action = policy.action==='project.update' ? projectUpdateAction(req.body) : policy.action;
    const level = actionRules[action].audit ? 'base' : req.actor.token ? 'advanced' : 'full';
    if (level === 'full' && !fullCoverage.has(action)) return next.handle();
    const {actor} = req;
    const params = Object.values(req.params).map(auditId).filter((id): id is string=>id!==null);
    const prefix = String(Reflect.getMetadata(PATH_METADATA,controller) ?? '');
    const path = String(Reflect.getMetadata(PATH_METADATA,handler) ?? '');
    const route = '/' + [prefix,path].flatMap(segment=>segment.split('/')).filter(Boolean).join('/');
    const objectId = req.scope?.issueId ?? params.at(-1) ?? (action==='account.self' ? actor.id : null);
    const event = action==='mfa.admin.verify' ? 'administratorVerified' : factorEvents[route];
    return defer(async () => auditContext.run({
      actorId:actor.id, oauthClientId:actor.token?.oauthClientId, pluginKey:actor.token?.pluginKey, via:actor.token?.pluginKey ? 'plugin' : actor.token ? (actor.token.serviceAccount ? 'service' : 'token') : 'session',
      credentialId:actor.token?.id ?? null, action, projectId:req.scope?.projectId ?? null, objectId,
      ip:demoMode() ? null : await clientAddress(req), userAgent:demoMode() ? 'other' : clientFamily(req.get('user-agent')), details:{method:req.method,route},level,
      subject:event ? {event,name:null} : undefined,
    },()=>lastValueFrom(next.handle())));
  }
}

@Require('audit.view')
@Controller('admin/audit')
class AuditController {
  constructor(@Inject(Database) private readonly db: Database) {}

  @ApiResponse(pageResultSchema(auditEntrySchema))
  @Get() list(@ApiQuery(auditQuerySchema) query: unknown) {
    const page = parse(auditQuerySchema,query);
    return queryPage<StoredAuditEntry>(this.db,auditEntries(page),page,auditSort);
  }
}

@Injectable()
export class AuditRetention extends Retention {
  private readonly days = positiveSetting('AUDIT_RETENTION_DAYS',180);

  constructor(@Inject(Database) private readonly db: Database) { super(); }

  async purge() {
    const {rowCount} = await this.db.pool.query(
      `WITH expired AS (SELECT id FROM audit_entries WHERE at < statement_timestamp()-$1*interval '1 day'
       ORDER BY at,id LIMIT 1000 FOR UPDATE SKIP LOCKED)
       DELETE FROM audit_entries a USING expired WHERE a.id=expired.id`,[this.days],
    );
    return rowCount;
  }
}

@Module({controllers:[AuditController,AuditSettingsController,AuditExportController],
  providers:[AuditRetention,AuditSiem,AuditSiemRetention,{provide:APP_INTERCEPTOR,useClass:AuditInterceptor}]})
export class featureModule {}
export {auditSignInFailure,recordSignIn} from './authentication';
export {auditActivityAround} from './activity';
export {legacyWritesByCaller} from './peer-write-evidence';
