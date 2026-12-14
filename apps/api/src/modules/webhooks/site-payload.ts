import {isObservabilityEvent, isSystemPolicyEvent, isTeamSiteEvent, securitySystemWebhookAction, systemWebhookAction,
  teamOperationSchema, webhookPayloadSchema, type Actor, type WebhookObject} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {AccessService} from '../../core';
import {admitsHomeProjects,homeProjectVisibility} from '../goals';
import {featureWebhookObjects} from './feature-payload';
import type {PublicEventReference} from './payload';
import {operationalObjects, projectCatalogueObjects, securityObjects} from './security-payload';
import {notificationObjects} from './notification-target';

type SsoConfiguration = Extract<WebhookObject,{kind:'sso-configuration'}>;
type SsoAccount = Extract<WebhookObject,{kind:'sso-account'}>;

function siteExportObjects(job: PublicEventReference) {
  const payloads = job.targets.map(({backupId:id,format,state,enabled,sandbox,jobId,mode,version}) => {
    switch (job.event_type) {
      case 'site-export.backup.changed': return {kind:'site-backup',id,format,state};
      case 'site-export.schedule.changed': return {kind:'site-backup-schedule',enabled,format};
      case 'site-export.maintenance.changed': return {kind:'site-maintenance',enabled};
      case 'site-export.site.restored': return {kind:'site-restoration',sandbox};
      case 'site-export.project.imported': return {kind:'project-transfer',id:jobId,projectId:job.project_id,mode,version};
      default: return undefined;
    }
  });
  const checked = webhookPayloadSchema.shape.objects.safeParse(payloads);
  return checked.success ? checked.data : [];
}

export async function siteWebhookObjects(client:PoolClient,actor:Actor,job:PublicEventReference,access:AccessService):Promise<WebhookObject[]|undefined> {
    const systemAction = systemWebhookAction(job.event_type);
    if (systemAction && !await access.can(actor,systemAction,{},client,'read')) return [];
    if (job.event_type==='api-limits.changed') {
      if (!await access.can(actor,'api-limits.inspect',{},client,'read')) return [];
      return job.targets.flatMap(({version}) => version ? [{kind:'api-limits',version}] : []);
    }
    if (job.event_type==='ai-agents.profile.changed') {
      const projectId = job.project_id;
      if (!projectId || !await access.can(actor,'ai-agents.manage',{projectId},client,'read')) return [];
      return job.targets.flatMap(({agentId,operation}) => agentId &&
        (operation==='create' || operation==='update' || operation==='delete')
        ? [{kind:'agent-profile',id:agentId,projectId,operation}] : []);
    }
    if (job.event_type === 'dashboard.system.changed')
      return job.targets.flatMap(({dashboardId}) => dashboardId ? [{kind:'system-dashboard',id:dashboardId}] : []);
    if (job.event_type.startsWith('site-export.')) {
      if (job.event_type==='site-export.project.imported') {
        const projectId = job.project_id;
        if (!projectId || !await access.can(actor,'project.view',{projectId},client,'read') ||
          !await access.can(actor,'site-export.project.manage',{projectId},client,'read')) return [];
      }
      return siteExportObjects(job);
    }
    if (job.event_type.startsWith('notification.') || job.event_type.startsWith('mail.'))
      return notificationObjects(access,client,actor,job);
    if (job.event_type === 'plans.changed' || job.event_type === 'import.completed' || job.event_type === 'push.policy.changed')
      return featureWebhookObjects(client,actor,job,access);
    if (securitySystemWebhookAction(job.event_type)) return securityObjects(client,actor,job,access);
    const catalogue = projectCatalogueObjects(job);
    if (catalogue) return catalogue;
    if (isObservabilityEvent(job.event_type)) return operationalObjects(client,actor,job,access);
    if (job.event_type.startsWith('goals.home.')) {
      if (!admitsHomeProjects(actor)) return [];
      const ids = job.targets.flatMap(target => target.homeProjectId ?? []);
      const {rows} = await client.query<{id: string}>(`SELECT p.id FROM goal_home_projects p
        WHERE p.id=ANY($3::uuid[]) AND ${homeProjectVisibility('p','$1','$2')}`, [actor.id,actor.sysadmin,ids]);
      const visible = new Set(rows.map(row => row.id));
      return job.targets.flatMap<Extract<WebhookObject,{kind:'home-project' | 'home-project-update'}>>(({homeProjectId,operation,updateId}) => {
        if (!homeProjectId || !visible.has(homeProjectId)) return [];
        if (job.event_type !== 'goals.home.project.changed')
          return updateId ? [{kind:'home-project-update',id:updateId,homeProjectId}] : [];
        return operation === 'created' || operation === 'updated' ? [{kind:'home-project',id:homeProjectId,operation}] : [];
      });
    }
    if (job.event_type==='chat.installation.changed') {
      if (!await access.can(actor,'chat.admin',{},client,'read')) return [];
      return job.targets.flatMap(({chatId,operation})=>chatId && (operation==='create'||operation==='connect'||operation==='disconnect'||operation==='delete')
        ? [{kind:'chat-installation',id:chatId,operation}] : []);
    }
    if (job.event_type==='chat.subscription.changed') {
      const projectId=job.project_id;
      if (!projectId || !await access.can(actor,'chat.manage',{projectId},client,'read')) return [];
      return job.targets.flatMap(({chatId,operation})=>chatId && (operation==='create'||operation==='update'||operation==='delete')
        ? [{kind:'chat-subscription',id:chatId,projectId,operation}] : []);
    }
    if (job.event_type === 'mcp.settings.changed') {
      if (!await access.can(actor,'mcp.manage',{},client,'read')) return [];
      return job.targets.flatMap(({version}) => version ? [{kind:'mcp-settings', version}] : []);
    }
    if (isTeamSiteEvent(job.event_type)) {
      if (!await access.can(actor,'teams.admin',{},client,'read')) return [];
      if (job.event_type === 'teams.hierarchy.changed')
        return job.targets.flatMap(({version}) => version ? [{kind:'issue-hierarchy',version}] : []);
      return job.targets.flatMap(({teamId,operation}) => {
        const action = teamOperationSchema.safeParse(operation);
        return teamId && action.success ? [{kind:'team',id:teamId,operation:action.data}] : [];
      });
    }
    if (job.event_type === 'admin-settings.changed') {
      if (!await access.can(actor,'admin-settings.manage',{},client,'read')) return [];
      return job.targets.flatMap(({version}) => version ? [{kind:'site-settings', version}] : []);
    }
    if (job.event_type.startsWith('oauth.')) {
      return job.event_type==='oauth.policy.changed' ? [{kind:'oauth-policy'}] :
        job.targets.flatMap(({clientId,userId})=>clientId ? [{kind:'oauth-client',id:clientId,...(userId && {userId})}] : []);
    }
    if (job.event_type.startsWith('sso.')) {
      switch (job.event_type) {
        case 'sso.configuration.changed':
          return job.targets.flatMap<SsoConfiguration>(({ssoKind,ssoId})=>
            ssoKind ? [{kind:'sso-configuration',configuration:ssoKind,...(ssoId && {id:ssoId})}] : []);
        case 'sso.account.provisioned':
          return job.targets.flatMap<SsoAccount>(({userId,providerId})=>
            userId && providerId ? [{kind:'sso-account',id:userId,providerId}] : []);
        case 'sso.signup.confirmed':
          return job.targets.flatMap<SsoAccount>(({userId})=>userId ? [{kind:'sso-account',id:userId}] : []);
        default: return [];
      }
    }
    if (isSystemPolicyEvent(job.event_type)) {
      return job.event_type==='policies.settings.changed'
        ? job.targets.flatMap(({version})=>version?[{kind:'access-policy',version}]:[])
        : job.targets.flatMap(({userId})=>userId?[{kind:'guest-assignment',id:userId}]:[]);
    }
}
