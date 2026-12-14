import { Link, useOutletContext } from 'react-router-dom';
import type { Project, ProjectPlugin } from '@taskcup/shared';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Badge, EmptyState, Loading, Notice } from '../../ui/components';
import { usePages } from '../../ui/hooks';

export function ProjectPlugins() {
  const { project } = useOutletContext<{ project: Project }>();
  const { t, number } = useText();
  const { user } = useSession();
  const list = usePages<ProjectPlugin>('/projects/' + encodeURIComponent(project.id) + '/plugins');
  const admin = user?.actions?.includes('plugins.configure');
  return (
    <section className="project-integration">
      <h2 className="section-heading">{t('integrations-overview.projectPlugins')}</h2>
      <p className="muted integration-lead">{t('integrations-overview.pluginsLead')}</p>
      <Notice error={list.error} />
      {!list.loaded && !list.error && <Loading />}
      {list.loaded && !list.items.length && (
        <EmptyState icon="puzzle" title={t('integrations-overview.noPlugins')}
          hint={t(admin ? 'integrations-overview.installPlugins' : 'integrations-overview.askPlugins')}>
          {admin && <Link className="btn" to="/admin/plugins">{t('integrations-overview.openPlugins')}</Link>}
        </EmptyState>
      )}
      {list.items.length > 0 && (
        <div className="table-panel">
          <table className="integration-table">
            <thead><tr>
              <th>{t('integrations-overview.plugin')}</th><th>{t('integrations-overview.version')}</th>
              <th>{t('integrations-overview.scope')}</th><th>{t('integrations-overview.modules')}</th>
            </tr></thead>
            <tbody>
              {list.items.map((plugin) => (
                <tr key={plugin.id}>
                  <td><strong>{plugin.name}</strong><small>{plugin.author}</small></td>
                  <td>{plugin.version}</td>
                  <td><Badge variant={plugin.scope === 'project' ? 'live' : 'neutral'} text={t(`integrations-overview.scope.${plugin.scope}`)} /></td>
                  <td>{number(plugin.modules)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {list.hasMore && <button className="btn more" disabled={list.busy} onClick={list.more}>{t('workspace.more')}</button>}
    </section>
  );
}
