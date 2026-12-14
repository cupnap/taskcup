import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { isObservabilityEvent, isProjectLifecycleEvent,isSystemPolicyEvent,isTeamSiteEvent,systemDirectoryWebhookAction,webhookEventSchema } from '@taskcup/shared';
import { Language, useText } from '../../i18n';
import { features } from '../../registry';
import type { MessageKey } from '../../i18n';
import { WebhookForm } from './forms';

vi.mock('../../session', () => ({useSession: () => ({})}));

function Label({label}: {label: MessageKey}) {
  const {t} = useText();
  return <span>{t(label)}</span>;
}

describe('webhook management navigation', () => {
  it('registers system administration and project settings using independent grants', () => {
    const global = features.flatMap(feature => feature.navigation ?? []).find(entry => entry.to === '/admin/webhooks');
    const project = features.flatMap(feature => feature.projectPages ?? []).find(entry => entry.path === 'settings/webhooks');
    expect(global).toMatchObject({permission:'webhook.manage'});
    expect(project).toMatchObject({permission:'webhook.project.manage'});
    expect(features.flatMap(feature => feature.pages ?? []).some(entry => entry.path === 'admin/webhooks')).toBe(true);
    expect(renderToStaticMarkup(<Language value="ru"><Label label={global!.label}/></Language>)).toContain('Вебхуки');
    expect(renderToStaticMarkup(<Language value="en"><Label label={project!.label!}/></Language>)).toContain('Webhooks');
  });

  it('offers public events only in supported subscription scopes and reserves site events for system subscriptions', () => {
    const options = (project: boolean) => {
      const path = project ? '/projects/p/webhooks' : '/admin/webhooks';
      const html = renderToStaticMarkup(<WebhookForm path={path} project={project} close={vi.fn()} saved={vi.fn()} />);
      return [...html.matchAll(/name="events" value="([^"]+)"/g)].map((match) => match[1]).sort();
    };
    expect(options(false)).toEqual(webhookEventSchema.options.filter(event => event !== 'access-requests.resolved').sort());
    const siteEvents = new Set(['api-limits.changed','site-export.backup.changed','site-export.maintenance.changed',
      'site-export.schedule.changed','site-export.site.restored']);
    expect(options(true)).toEqual(webhookEventSchema.options.filter(event =>
      !event.startsWith('admin-settings.') && event !== 'dashboard.system.changed' && event !== 'screens.catalogue.changed' && event !== 'automation.usage.threshold' && event !== 'automation.retention.changed' && event !== 'mcp.settings.changed' && event !== 'chat.installation.changed' &&
      event !== 'plans.changed' && !event.startsWith('sso.') && !event.startsWith('oauth.') && !event.startsWith('push.') && !isObservabilityEvent(event) && !isSystemPolicyEvent(event) && !isTeamSiteEvent(event) &&
      !systemDirectoryWebhookAction(event) && !isProjectLifecycleEvent(event) &&
      event !== 'projects.template.changed' && event !== 'projects.category.changed' &&
      event !== 'issue-config.catalogue.changed' && event !== 'ai.settings.changed' && event !== 'export.settings.changed' &&
      event !== 'mail.template.changed' && event !== 'notification.event.changed' &&
      !event.startsWith('goals.home.') && !siteEvents.has(event) && !event.startsWith('directory-sync.') && !event.startsWith('audit.') && !event.startsWith('security-detect.')).sort());
  });
});
