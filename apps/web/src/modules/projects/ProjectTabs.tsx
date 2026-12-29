import {useState} from 'react';
import {Link, useLocation} from 'react-router-dom';
import {projectSectionsSchema, type ProjectSectionsPreference} from '@taskcup/shared';
import {send} from '../../client';
import type {ProjectPageEntry} from '../../feature';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Icon} from '../../ui/icon';
import {phoneScreen, useMediaQuery} from '../../ui/media';
import {useModules, usePluginTitle} from '../plugin-host/PluginSlots';
import {SectionEditor} from '../views/SectionEditor';
import {useNavigationState} from '../views/navigation-state';
import {arrangeSections, mergeSavedSections, openSection, type ProjectSection} from './project-sections';
import {SectionMenu} from './SectionMenu';
import {menuSize, pinnedSize, useStripFit} from './use-strip-fit';
import './project-tabs.css';

export function ProjectTabs({projectId, base, pages, settingsPath, inSettings, demo}: {
  projectId: string;
  base: string;
  pages: readonly ProjectPageEntry[];
  settingsPath?: string;
  inSettings: boolean;
  demo: boolean;
}) {
  const {t} = useText();
  const {user} = useSession();
  const {pathname} = useLocation();
  const phone = useMediaQuery(phoneScreen);
  const plugins = useModules({slot: 'project.tab', projectId}, !demo);
  const pluginTitle = usePluginTitle();
  const {projectSections, setProjectSections} = useNavigationState();
  const [editing, edit] = useState(false);
  const {strip, ruler, fits} = useStripFit();

  const sections: ProjectSection[] = [
    ...pages.map(page => ({
      id: page.path, label: t(page.label!), icon: page.icon, primary: page.primary, group: page.group ?? 'project' as const,
    })),
    ...plugins.map(module => ({
      id: 'plugins/' + module.installationId + '/' + module.key, label: pluginTitle(module), icon: 'puzzle' as const, group: 'apps' as const,
    })),
  ];
  const settings: ProjectSection | undefined = settingsPath === undefined ? undefined
    : {id: settingsPath, label: t('projects.settings'), icon: 'settings', group: 'settings'};
  const pinned = phone ? undefined : settings;
  const entries = settings && !pinned ? [...sections, settings] : sections;
  const current = inSettings ? settings?.id : openSection(sections, base, pathname);
  const saved = projectSections?.sections;
  const {bar, menu} = arrangeSections(entries, {saved, current, fits});
  const customizable = !!user?.actions?.includes('views.personal.write') && !!projectSections;

  const link = (section: ProjectSection, className?: string) => {
    const active = section.id === current;
    return <Link key={section.id} to={base + (section.id && '/' + section.id)} aria-current={active ? 'page' : undefined}
      className={[active && 'active', className].filter(Boolean).join(' ') || undefined}>
      {section.icon && <Icon name={section.icon} />}
      <span>{section.label}</span>
    </Link>;
  };
  const sample = (id: string, label: string, icon?: ProjectSection['icon']) =>
    <span key={id} data-section={id}>{icon && <Icon name={icon} />}<span data-label={label} /></span>;

  return <>
    <nav className="tabs project-tabs" ref={strip} aria-label={t('projects.projectNav')}>
      {bar.map(section => link(section))}
      {menu && <SectionMenu menu={menu} phone={phone} link={link} customize={customizable ? () => edit(true) : undefined} />}
      {pinned && link(pinned, 'project-tabs-pinned')}
      <div className="project-tabs-ruler" aria-hidden="true">
        <div ref={ruler}>
          {entries.map(({id, label, icon}) => sample(id, label, icon))}
          <span data-section={menuSize}>
            <span data-label={t('projects.moreSections')} />
            <span className="project-tabs-count" data-label="88" />
            <Icon name="down" />
          </span>
          {pinned && sample(pinnedSize, pinned.label, pinned.icon)}
        </div>
      </div>
    </nav>
    {editing && <SectionEditor title={t('projects.customizeSections')} hint={t('projects.customizeSectionsHint')}
      items={sections} close={() => edit(false)}
      current={saved ? saved.filter(id => sections.some(section => section.id === id))
        : sections.filter(section => section.primary).map(({id}) => id)}
      save={async next => setProjectSections(await send<ProjectSectionsPreference>('/views/project-sections', 'PUT', projectSectionsSchema,
        {sections: mergeSavedSections(next, saved ?? [], sections.map(({id}) => id))}))} />}
  </>;
}
