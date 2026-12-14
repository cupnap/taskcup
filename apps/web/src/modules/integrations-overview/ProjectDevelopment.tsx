import { Link, useOutletContext } from 'react-router-dom';
import type { Project, ProjectRepository } from '@taskcup/shared';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { EmptyState, Loading, Notice } from '../../ui/components';
import { usePages } from '../../ui/hooks';

const providers = { gitlab: 'GitLab', bitbucket: 'Bitbucket', github: 'GitHub' } as const;

export function ProjectDevelopment() {
  const { project } = useOutletContext<{ project: Project }>();
  const { t } = useText();
  const { user } = useSession();
  const list = usePages<ProjectRepository>('/projects/' + encodeURIComponent(project.id) + '/repositories');
  const admin = user?.actions?.includes('vcs.manage');
  return (
    <section className="project-integration">
      <h2 className="section-heading">{t('integrations-overview.development')}</h2>
      <p className="muted integration-lead">{t('integrations-overview.developmentLead')}</p>
      <Notice error={list.error} />
      {!list.loaded && !list.error && <Loading />}
      {list.loaded && !list.items.length && (
        <EmptyState icon="git" title={t('integrations-overview.noRepositories')}
          hint={t(admin ? 'integrations-overview.linkRepositories' : 'integrations-overview.askRepositories')}>
          {admin && <Link className="btn" to="/admin/git">{t('integrations-overview.openGit')}</Link>}
        </EmptyState>
      )}
      {list.items.length > 0 && (
        <div className="table-panel">
          <table className="integration-table">
            <thead><tr><th>{t('integrations-overview.repository')}</th><th>{t('integrations-overview.connection')}</th></tr></thead>
            <tbody>
              {list.items.map((repository) => (
                <tr key={repository.id}>
                  <td>
                    <strong>{repository.url ? <a href={repository.url} target="_blank" rel="noreferrer">{repository.name}</a> : repository.name}</strong>
                    <small>{repository.path}</small>
                  </td>
                  <td>{repository.connection}<small>{providers[repository.provider]}</small></td>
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
