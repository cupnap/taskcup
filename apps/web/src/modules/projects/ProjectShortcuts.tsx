import {useState} from 'react';
import {useOutletContext} from 'react-router-dom';
import {projectShortcutCreateSchema,projectShortcutPatchSchema,type Project,type ProjectShortcut} from '@taskcup/shared';
import {command,send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {EmptyState, Input, Loading, Notice} from '../../ui/components';
import {usePages, useTask} from '../../ui/hooks';
import {useSteadyPages} from '../../ui/steady-reads';
import {Icon} from '../../ui/icon';
import type {ProjectContext} from './Detail';


export function SidebarShortcuts({project}: {project?:Project}) {
  const {t} = useText();
  const {projectVersion} = useSession();
  const visible = project?.actions.includes('project.view');
  const list = useSteadyPages<ProjectShortcut>(project && visible ? '/projects/' + project.id + '/shortcuts' : null, projectVersion);
  if (!visible || !list.items.length) return null;
  return <section className="sidebar-project-shortcuts" aria-label={t('projects.shortcuts')}>
    <p className="nav-heading project-group">{t('projects.shortcuts')}</p>
    {list.items.map(item => <a className="side-link project-link" key={item.id} href={item.url} target="_blank" rel="noreferrer">
      <Icon name="link" /><span title={item.name}>{item.name}</span>
    </a>)}
    {list.hasMore && <button className="text-btn" type="button" onClick={list.more} disabled={list.busy}>{t('workspace.more')}</button>}
  </section>;
}

export function ProjectShortcuts() {
  const {t} = useText();
  const {project,base,refresh} = useOutletContext<ProjectContext>();
  const {projectVersion} = useSession();
  const manage = project.actions.includes('project.update');
  const path = base + '/shortcuts';
  const list = usePages<ProjectShortcut>(path, projectVersion);
  const task = useTask();
  const [editing, setEditing] = useState<ProjectShortcut | 'new'>();
  const shortcut = editing === 'new' ? undefined : editing;
  return <div className="form-column">
    <div className="project-section-title">
      <h2 className="section-heading">{t('projects.shortcuts')}</h2>
      {manage && !editing && <button className="btn" type="button" onClick={() => {task.clear(); setEditing('new');}}>
        <Icon name="plus" />{t('projects.addShortcut')}
      </button>}
    </div>
    {manage && editing && <form className="panel stack" key={shortcut?.id ?? 'new'} onSubmit={event => {
      event.preventDefault();
      const data = Object.fromEntries(new FormData(event.currentTarget));
      void task.run(async () => {
        if (shortcut) await send(path + '/' + shortcut.id,'PATCH',projectShortcutPatchSchema,data);
        else await send(path,'POST',projectShortcutCreateSchema,data);
        setEditing(undefined);
        refresh();
      },'workspace.saved');
    }}>
      <Input autoFocus name="name" label={t('projects.shortcutName')} defaultValue={shortcut?.name} maxLength={120} required />
      <Input type="url" name="url" label={t('projects.shortcutUrl')} defaultValue={shortcut?.url} maxLength={2048} required />
      <div className="button-row">
        <button className="btn primary" disabled={task.busy}>{t(shortcut ? 'workspace.save' : 'projects.addShortcut')}</button>
        <button className="btn" type="button" disabled={task.busy} onClick={() => {setEditing(undefined); task.clear();}}>{t('workspace.cancel')}</button>
      </div>
    </form>}
    <Notice {...task} /><Notice error={list.error} />
    {!list.loaded && !list.error && <Loading />}
    {list.loaded && (list.items.length ? <ul className="panel project-shortcut-list">
      {list.items.map(item => <li key={item.id}>
        <a href={item.url} target="_blank" rel="noreferrer"><Icon name="link" />{item.name}</a>
        {manage && <div className="button-row">
          <button className="text-btn" type="button" disabled={task.busy} onClick={() => {task.clear(); setEditing(item);}}>{t('projects.editShortcut')}</button>
          <button className="text-btn danger" type="button" disabled={task.busy} onClick={() => {
            if (!window.confirm(t('projects.removeShortcutConfirm',{name:item.name}))) return;
            void task.run(async () => {
              await command(path + '/' + item.id,'DELETE');
              if (shortcut?.id === item.id) setEditing(undefined);
              refresh();
            },'workspace.saved');
          }}>{t('projects.removeShortcut')}</button>
        </div>}
      </li>)}
    </ul> : <EmptyState icon="link" title={t('projects.noShortcuts')} hint={t('projects.noShortcutsHelp')} />)}
    {list.hasMore && <button className="btn more" type="button" disabled={list.busy} onClick={list.more}>{t('workspace.more')}</button>}
  </div>;
}
