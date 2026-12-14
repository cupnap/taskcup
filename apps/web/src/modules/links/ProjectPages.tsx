import type {Project} from '@taskcup/shared';
import {useOutletContext} from 'react-router-dom';
import {useText} from '../../i18n';
import {PluginSlots} from '../plugin-host/PluginSlots';
import {LinkCollection} from './LinkCollection';

export function ProjectPages() {
  const {project} = useOutletContext<{project: Project}>();
  const {t} = useText();
  return <section className="links-page">
    <LinkCollection key={project.id} mode="pages" projectId={project.id} path={'/projects/' + encodeURIComponent(project.id) + '/pages'}
      canManage={!project.archived && project.actions.includes('links.pages.manage')} heading={add => <header className="links-heading">
        <div><h1>{t('links.pages')}</h1><p className="muted">{t('links.pagesHelp')}</p></div>
        {add}
      </header>} />
    {!project.archived && <PluginSlots slot="project.pages" projectId={project.id}/>}
  </section>;
}
