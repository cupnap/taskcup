import { createContext, useContext, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import type { Project } from '@taskcup/shared';
import { useText, type MessageKey } from '../../i18n';
import { Icon } from '../../ui/icon';
import type { AdminGroup } from '../../feature';

export const HeaderContext = createContext<HTMLDivElement | null>(null);

export function HeaderContextSlot({children}: {children: ReactNode}) {
  const container = useContext(HeaderContext);
  return container ? createPortal(children, container) : null;
}

export function WorkspaceBreadcrumbs({section, administration = false, group}: {
  section: MessageKey; administration?: boolean; group?: AdminGroup;
}) {
  const {t} = useText();
  return (
    <nav className="project-crumbs" aria-label={t('workspace.breadcrumbs')}>
      <span>{t(administration ? 'workspace.admin' : 'workspace.workspace')}</span>
      <Icon name="chevron" />
      {administration && group && <><span className="crumb-group">{t(`workspace.group.${group}`)}</span><Icon name="chevron" /></>}
      <b className="crumb-project" aria-current="page">{t(section)}</b>
    </nav>
  );
}

export function ProjectBreadcrumbs({project, issueKey}: {project?: Project; issueKey?: string}) {
  const {t} = useText();
  return (
    <nav className="project-crumbs" aria-label={t('workspace.breadcrumbs')}>
      <Link to="/projects">{t('workspace.projects')}</Link>
      <Icon name="chevron" />
      {project && issueKey ? (
        <>
          <Link className="crumb-project" to={'/projects/' + project.id} title={project.name}>{project.name}</Link>
          <Icon name="chevron" />
          <code className="crumb-issue-key" aria-current="page" title={issueKey}>{issueKey}</code>
        </>
      ) : project ? <b className="crumb-project" aria-current="page" title={project.name}>{project.name}</b>
        : <code className="crumb-project" aria-current="page" title={issueKey}>{issueKey}</code>}
    </nav>
  );
}
