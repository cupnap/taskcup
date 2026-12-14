import {useCallback, useEffect, useId, useRef, useState, type ReactNode} from 'react';
import {Link, useOutletContext} from 'react-router-dom';
import {
  componentPageSchema, componentPatchSchema, type ComponentPage, type ComponentTransfer, type Project, type ProjectComponent,
} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {useProjectEvents} from '../../realtime';
import {Avatar, Badge, EmptyState, Field, Input, Loading, Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {useDelayed, useLiveIssuePages} from '../issues/api';
import {More} from '../issues/common';
import {AssignmentSettings, ComponentEditor} from './Editor';
import {ComponentLeadWarning} from './ComponentLeadWarning';
import {DeleteComponent, MergeComponent} from './TransferDialogs';
import {TransferProgress} from './TransferProgress';
import {componentList} from './paths';

type Edit = {mode: 'create'} | {mode: 'edit' | 'merge' | 'remove'; component: ProjectComponent};

export function ComponentsPage() {
  const {t} = useText();
  const {project, base} = useOutletContext<{project: Project; base: string}>();
  const [search, setSearch] = useState('');
  const [state, setState] = useState<ComponentPage['state']>('all');
  const [version, setVersion] = useState(0);
  const [edit, setEdit] = useState<Edit>();
  const [lastTransfer, setTransfer] = useState<{projectId: string; job: ComponentTransfer}>();
  const transfer = lastTransfer?.projectId === project.id ? lastTransfer.job : undefined;
  const title = useId();
  const add = useRef<HTMLButtonElement>(null);
  const focusAfterRemoval = useRef(false);
  useEffect(() => {
    if (edit || !focusAfterRemoval.current) return;
    focusAfterRemoval.current = false;
    add.current?.focus({preventScroll: true});
  }, [edit]);
  const viewSettings = (project.readActions ?? project.actions).includes('components.manage');
  const manage = !project.archived && project.actions.includes('components.manage');
  const path = base + '/components';
  const q = useDelayed(search.trim());
  const filtered = !!q || state !== 'all';
  const list = useLiveIssuePages<ProjectComponent>(componentList(path, state, q), version);
  const refresh = useCallback(() => setVersion(n => n + 1), []);
  useProjectEvents(project.id, event => {
    if (event.type === 'components.changed' || event.type === 'issue.created' ||
        event.type === 'issue.updated' || event.type === 'issue.deleted') refresh();
  }, refresh);
  function close() {
    setEdit(undefined);
  }
  const dialog = {
    path, close,
    saved: () => {
      close();
      refresh();
    },
    queued: (job: ComponentTransfer) => {
      setTransfer({projectId: project.id, job});
      focusAfterRemoval.current = true;
      close();
      refresh();
    },
  };

  return <section className="components-screen" aria-labelledby={title}>
    <header className="components-heading">
      <div>
        <h2 id={title}>{t('components.title')}</h2>
        <p className="muted">{t('components.intro')}</p>
      </div>
      {manage && <button type="button" className="btn primary" ref={add} onClick={() => setEdit({mode: 'create'})}>
        <Icon name="plus" />{t('components.create')}
      </button>}
    </header>
    {viewSettings && transfer && <TransferProgress key={transfer.transferId} path={path} transferId={transfer.transferId}
      initial={transfer} completed={refresh} dismiss={() => setTransfer(undefined)} />}
    <div className="components-filters">
      <Input type="search" value={search} onChange={event => setSearch(event.currentTarget.value)} maxLength={120} label={t('components.search')} />
      <Field label={t('components.state')}>
        <select value={state} onChange={event => setState(componentPageSchema.shape.state.parse(event.currentTarget.value))}>
          {componentPageSchema.shape.state.removeDefault().options.map(value =>
            <option key={value} value={value}>{t(`components.state.${value}`)}</option>)}
        </select>
      </Field>
    </div>
    <Notice error={list.error} />
    {!list.loaded && !list.error && <Loading />}
    {list.loaded && !list.items.length && !list.error && <EmptyState
      icon="layers" title={t(filtered ? 'components.noMatches' : 'components.empty')}
      hint={t(filtered ? 'components.noMatchesHint' : manage ? 'components.emptyManage' : 'components.emptyRead')} />}
    {!!list.items.length && <div className="table-panel components-table-panel">
      <table className="components-table" aria-label={t('components.title')}>
        <thead>
          <tr>
            <th scope="col">{t('components.name')}</th>
            <th scope="col">{t('components.lead')}</th>
            <th scope="col">{t('components.defaultAssignee')}</th>
            <th scope="col">{t('components.issueCount')}</th>
            {manage && <th scope="col">{t('components.actions')}</th>}
          </tr>
        </thead>
        <tbody>
          {list.items.map(component => <ComponentRow key={component.id} component={component}
            project={project} manage={manage} viewSettings={viewSettings} trackedTransfer={transfer?.transferId}
            edit={setEdit} path={path} refresh={refresh}
            archiveChangesFilter={state !== 'all'} focusAfterArchive={() => add.current?.focus({preventScroll: true})} />)}
        </tbody>
      </table>
    </div>}
    {list.hasMore && <More busy={list.busy} more={list.more} />}
    {viewSettings && <AssignmentSettings path={path + '/settings'} projectId={project.id} readOnly={!manage} />}
    {manage && edit?.mode === 'create' && <ComponentEditor {...dialog} projectId={project.id} />}
    {manage && edit?.mode === 'edit' && <ComponentEditor {...dialog} projectId={project.id} component={edit.component} />}
    {manage && edit?.mode === 'merge' && <MergeComponent {...dialog} component={edit.component} />}
    {manage && edit?.mode === 'remove' && <DeleteComponent {...dialog} component={edit.component} />}
  </section>;
}

function ComponentCell({label, children}: {label: string; children: ReactNode}) {
  return <td className="components-table-meta"><span className="components-mobile-label" aria-hidden="true">{label}</span><div>{children}</div></td>;
}

function ComponentRow({component, project, manage, viewSettings, trackedTransfer, edit, path, refresh, archiveChangesFilter, focusAfterArchive}: {
  component: ProjectComponent; project: Project; manage: boolean; viewSettings: boolean; trackedTransfer?: string;
  edit: (input: Edit) => void;
  path: string; refresh: () => void; archiveChangesFilter: boolean; focusAfterArchive: () => void;
}) {
  const {t, number} = useText();
  const count = number(component.issueCount);
  const q = 'project = ' + JSON.stringify(project.key) + ' AND component = ' + JSON.stringify(component.id);
  const search = '/search?' + new URLSearchParams({q});
  return <tr>
    <td className="components-item">
      <div className="components-item-title">
        <strong>{component.name}</strong>
        {component.archived && <Badge text={t('components.archived')} />}
      </div>
      {component.description && <p className="muted components-item-description">{component.description}</p>}
      {component.transferId && component.transferId !== trackedTransfer && (viewSettings
        ? <TransferProgress path={path} transferId={component.transferId} completed={refresh} />
        : <Badge text={t('components.transferQueued')} />)}
    </td>
    <ComponentCell label={t('components.lead')}>
      {component.leadName ? <span className="components-lead"><Avatar name={component.leadName} /><span>{component.leadName}</span></span>
        : <span className="muted">{t('components.noLead')}</span>}
    </ComponentCell>
    <ComponentCell label={t('components.defaultAssignee')}>
      {t(`components.assignee.${component.defaultAssignee}`)}
      {component.leadUnassignable && <ComponentLeadWarning />}
    </ComponentCell>
    <ComponentCell label={t('components.issueCount')}>
      {component.issueCount > 0
        ? <Link to={search} aria-label={t('components.issueCountLink', {name: component.name, count})}>{count}</Link>
        : <span className="muted">{count}</span>}
    </ComponentCell>
    {manage && <td className="components-actions-cell">
      {!component.transferId &&
        <ComponentActions component={component} edit={edit} path={path} refresh={refresh}
          focusAfterArchive={archiveChangesFilter ? focusAfterArchive : undefined} />}
    </td>}
  </tr>;
}

function ComponentActions({component, edit, path, refresh, focusAfterArchive}: {
  component: ProjectComponent; edit: (input: Edit) => void;
  path: string; refresh: () => void; focusAfterArchive?: () => void;
}) {
  const {t} = useText();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const task = useTask();
  function close() {
    setOpen(false);
    trigger.current?.focus({preventScroll: true});
  }
  const openDialog = (mode: 'edit' | 'merge' | 'remove') => {
    close();
    edit({mode, component});
  };
  return <div className="components-actions" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }} onKeyDown={event => {
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      close();
    }
  }}>
    <button type="button" className="icon-btn" ref={trigger}
      aria-label={t('components.itemActions', {name: component.name})}
      aria-expanded={open} aria-controls={open ? id : undefined} aria-busy={task.busy} disabled={task.busy}
      onClick={() => setOpen(value => !value)}>
      <Icon name="dots" />
    </button>
    {open && <div id={id} className="components-action-menu">
      <button type="button" onClick={() => openDialog('edit')}>{t('issues.edit')}</button>
      <button type="button" onClick={() => {
        close();
        void task.run(async () => {
          await send(path + '/' + component.id, 'PATCH', componentPatchSchema, {archived: !component.archived});
          refresh();
          window.requestAnimationFrame(() => {
            if (focusAfterArchive) focusAfterArchive();
            else trigger.current?.focus({preventScroll: true});
          });
        });
      }}>{t(component.archived ? 'components.restore' : 'components.archive')}</button>
      <button type="button" onClick={() => openDialog('merge')}>{t('components.merge')}</button>
      <button type="button" className="component-delete" onClick={() => openDialog('remove')}>{t('components.remove')}</button>
    </div>}
    <Notice error={task.error} />
  </div>;
}
