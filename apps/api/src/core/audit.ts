import {AsyncLocalStorage} from 'node:async_hooks';
import {isIP} from 'node:net';
import {idSchema, type Action, type Actor, type AuditCredentialEvent, type AuditEntry} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {appendEvents} from './outbox/storage';

type AuditContext = Pick<AuditEntry,'actorId'|'via'|'credentialId'|'ip'|'userAgent'|'details'|'objectId'|'projectId'> & {
  action:Action|'auth.sign-in'|'auth.sign-out'|'audit.export'|'query.export'|'issue-ops.archive.export';
  oauthClientId?:string;
  pluginKey?:string;
  objectName?:string;
  subject?:{event:NonNullable<AuditEntry['event']>;name:string|null};
  outcome?:AuditEntry['outcome'];
  level?:AuditEntry['level'];
};
export const auditContext = new AsyncLocalStorage<AuditContext>();

const productVersion = /(?:^|\s)(Edg|EdgA|EdgiOS|OPR|YaBrowser|HeadlessChrome|Chrome|CriOS|Version|Safari|Firefox|FxiOS|curl|Wget|python-requests|node|Go-http-client|PostmanRuntime|HTTPie)\/(\d{1,4}(?:\.\d{1,4}){0,3})(?=$|\s)/g;
const clientProducts = [
  'Edg','EdgA','EdgiOS','OPR','YaBrowser','HeadlessChrome','Chrome','CriOS','Firefox','FxiOS',
  'curl','Wget','python-requests','node','Go-http-client','PostmanRuntime','HTTPie',
] as const;

export function clientFamily(header: string | undefined) {
  const versions = new Map<string,string>();
  for (const [,product,version] of (header ?? '').slice(0,1024).matchAll(productVersion))
    versions.set(product!,version!);
  for (const product of clientProducts) {
    const version = versions.get(product);
    if (version) return (product === 'HeadlessChrome' ? 'Chrome' : product)+'/'+version;
  }
  if (versions.has('Safari') && versions.has('Version')) return 'Safari/'+versions.get('Version');
  return header === 'node' ? 'node' : 'other';
}

const browserFamilies = {
  Edg:'edge', EdgA:'edge', EdgiOS:'edge', OPR:'opera', YaBrowser:'yandex',
  Chrome:'chrome', CriOS:'chrome', Firefox:'firefox', FxiOS:'firefox', Safari:'safari',
} as const;
const operatingSystems = [
  [/\biPhone\b/i,'iphone'], [/\biPad\b/i,'ipad'], [/\bAndroid\b/i,'android'], [/\bCrOS\b/i,'chromeos'],
  [/\bWindows\b/i,'windows'], [/\bMacintosh\b|\bMac OS X\b/i,'macos'], [/\bLinux\b/i,'linux'],
] as const;

export function sessionDevice(header: string | undefined) {
  const agent = (header ?? '').slice(0,1024);
  const [product] = clientFamily(agent).split('/',1);
  const browser = Object.hasOwn(browserFamilies,product!)
    ? browserFamilies[product as keyof typeof browserFamilies] : 'other';
  const os = operatingSystems.find(([marker]) => marker.test(agent))?.[1] ?? 'other';
  return {browser,os};
}
// A module may record the display name of a known credential object only.
export function auditCredentialName(name:string) {
  return /(?:trk|toa|tor|toc|tov|ocs)_[A-Za-z0-9_-]{43}/.test(name) ? null : name;
}
export function recordCredentialAudit(event: AuditCredentialEvent, name: string) {
  const context = auditContext.getStore();
  if (context) context.subject = {event,name:auditCredentialName(name)};
}

export function auditActor(actor: Actor) {
  const {token} = actor;
  return {
    actorId:actor.id, credentialId:token?.id ?? null, oauthClientId:token?.oauthClientId, pluginKey:token?.pluginKey,
    via:(token?.pluginKey ? 'plugin' : token ? (token.serviceAccount ? 'service' : 'token') : 'session') as AuditEntry['via'],
  };
}

export function auditId(value: unknown): string|null {
  return typeof value==='string' && idSchema.safeParse(value).success ? value : null;
}

export async function appendAudit(client: PoolClient, result: unknown, context = auditContext.getStore()) {
  if (!context) return;
  const item = result && typeof result==='object' ? result : {};
  const id = ('id' in item && auditId(item.id)) || ('userId' in item && auditId(item.userId)) || context.objectId;
  const project = context.projectId ?? ('projectId' in item ? auditId(item.projectId) : null) ??
    (context.action==='project.create' ? id : null);
  await client.query(
    `INSERT INTO audit_entries(actor_id,via,credential_id,action,project_id,object_id,ip,user_agent,method,route,event,object_name,
       plugin_key,oauth_client_id,outcome,coverage_level,row_count,export_filter,cancelled_jobs,issue_keys)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
    [context.actorId, context.via, context.credentialId, context.action, project, id,
      context.ip && isIP(context.ip) ? context.ip : null, context.userAgent, context.details.method, context.details.route,
      context.subject?.event ?? null, context.subject?.name ?? context.objectName ?? null, context.pluginKey ?? null,context.oauthClientId ?? null,
      context.outcome ?? 'success',context.level ?? 'base',context.details.rows ?? null,context.details.filter?.slice(0,1000) ?? null,
      context.details.cancelledJobs ?? null, context.details.issueKeys ?? null],
  );
  if (context.actorId && ['permissions.admin','permissions.manage','permissions.security','permission-directory.admin',
    'permission-levels.admin','project.members.manage'].includes(context.action) && context.outcome !== 'failure') {
    await appendEvents(client,[{type:'security-detect.activity',payload:{id:context.actorId,kind:'permissionChange',count:1}}]);
  }
}
