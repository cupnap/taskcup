import { useEffect, useRef, useState } from 'react';
import { Link, useOutletContext, useSearchParams } from 'react-router-dom';
import { versionPositionSchema, versionStatusSchema, type Project, type ReleaseVersion, type VersionTransfer } from '@taskcup/shared';
import { send } from '../../client';
import {useDemoMode} from '../demo/Demo';
import { useText, type MessageKey } from '../../i18n';
import { EmptyState, Field, Input, Loading, Notice } from '../../ui/components';
import { usePages, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { More } from '../issues/common';
import { useReleaseUpdates } from './live';
import { VersionTransferProgress } from './TransferProgress';
import { projectReleasesPath, projectVersionsPath } from './VersionPicker';
import { VersionDialog, type VersionDialogRequest } from './VersionDialog';
import { Overdue, VersionActions, VersionDate, VersionProgress, VersionStatus } from './version-ui';

type TrackedTransfer = VersionTransfer & {name: string; done?: boolean};

export function ReleaseList() {
  const {t} = useText();
  const {project} = useOutletContext<{project: Project}>();
  const [params, setParams] = useSearchParams();
  const search = params.get('q') ?? '';
  const selectedStatus = versionStatusSchema.safeParse(params.get('status')).data ?? '';
  const endpoint = projectVersionsPath(project.id);
  const path = projectReleasesPath(project.id);
  const demo = useDemoMode();
  const canManage = !demo && project.actions.includes('releases.manage');
  const canReadTransfers = !demo && (project.readActions ?? project.actions).includes('releases.manage');
  const [revision, setRevision] = useState(0);
  const [editor, setEditor] = useState<VersionDialogRequest>();
  const [success, setSuccess] = useState<MessageKey>();
  const [jobs, setJobs] = useState<{projectId: string; items: TrackedTransfer[]}>();
  const [drag, setDrag] = useState<string>();
  const [target, setTarget] = useState<string>();
  const [restore, setRestore] = useState<{id: string; direction: 'up' | 'down'}>();
  const task = useTask();
  const query = new URLSearchParams({
    ...(search.trim() && {q: search.trim()}),
    ...(selectedStatus && {status: selectedStatus}),
  });
  const source = endpoint + (query.size ? '?' + query : '');
  const result = usePages<ReleaseVersion>(source, revision);
  const [previousPage, setPreviousPage] = useState<{source: string; items: ReleaseVersion[]; hasMore: boolean}>();
  useEffect(() => {
    if (result.loaded) setPreviousPage({source, items: result.items, hasMore: result.hasMore});
  }, [source, result.loaded, result.items, result.hasMore]);
  const displayed = !result.loaded && !result.error && previousPage?.source === source ? previousPage : result;
  const versions = displayed.items;
  const transfers = jobs?.projectId === project.id ? jobs.items : [];
  const latestTransfer = transfers.at(-1)?.transferId;
  const refresh = () => setRevision(n => n + 1);
  const hasOrdering = canManage && !query.size;
  const orderable = hasOrdering && !task.busy;
  const table = useRef<HTMLTableElement>(null);
  useReleaseUpdates(project.id, refresh);
  useEffect(() => {
    if (!restore || !orderable || !result.loaded) return;
    const row = Array.from(table.current?.rows ?? []).find(row => row.dataset.version === restore.id);
    const button = row?.querySelector<HTMLButtonElement>('[data-direction=' + restore.direction + ']:not(:disabled)')
      ?? row?.querySelector<HTMLButtonElement>('[data-direction]:not(:disabled)');
    (button ?? row?.querySelector<HTMLAnchorElement>('a'))?.focus();
    setRestore(undefined);
  }, [restore, orderable, result.loaded]);

  function filter(key: string, value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, {replace: true});
  }

  function reorder(id: string, beforeId: string | null, direction?: 'up' | 'down') {
    if (!orderable || id === beforeId) return;
    setSuccess(undefined);
    void task.run(async () => {
      await send(endpoint + '/' + id + '/position', 'PUT', versionPositionSchema, {beforeId});
      if (direction) setRestore({id, direction});
      refresh();
    }, 'releases.moved');
  }

  function startEditor(request: VersionDialogRequest) {
    setSuccess(undefined);
    task.clear();
    setEditor(request);
  }

  function updateTransfers(update: (items: TrackedTransfer[]) => TrackedTransfer[]) {
    setJobs(previous => ({
      projectId: project.id,
      items: update(previous?.projectId === project.id ? previous.items : []),
    }));
  }

  return (
    <section className="releases-page">
      <header className="releases-heading">
        <h1>{t('releases.title')}</h1>
        {canManage && <button className="btn primary" type="button" onClick={() => startEditor({action: 'create'})}>
          <Icon name="plus" />{t('releases.create')}
        </button>}
      </header>
      {canReadTransfers && transfers.map(({transferId, name}) => (
        <VersionTransferProgress key={transferId} projectId={project.id} transferId={transferId} name={name}
          focus={transferId === latestTransfer} canRetry={canManage}
          completed={() => {
            updateTransfers(items => items.map(item => item.transferId === transferId ? {...item, done: true} : item));
            refresh();
          }}
          dismiss={() => updateTransfers(items => items.filter(item => item.transferId !== transferId))} />
      ))}
      {(versions.length > 0 || !!query.size || !result.loaded) && (
        <div className="releases-filters">
          <Input label={t('releases.search')} type="search" maxLength={120}
            value={search} onChange={event => filter('q', event.target.value)} />
          <Field label={t('releases.filterStatus')}>
            <select value={selectedStatus} onChange={event => filter('status', event.target.value)}>
              <option value="">{t('releases.allStatuses')}</option>
              {versionStatusSchema.options.map(state => <option value={state} key={state}>{t(`releases.${state}`)}</option>)}
            </select>
          </Field>
        </div>
      )}
      <Notice error={task.error ?? result.error} success={success ?? task.success} />
      {!result.loaded && !result.error && !versions.length && <Loading />}
      {result.loaded && !result.items.length && (
        query.size ? <p role="status" className="release-empty-note">{t('releases.noMatches')}</p>
        : <EmptyState icon="flag" title={t('releases.emptyTitle')} hint={t(canManage ? 'releases.emptyHint' : 'releases.emptyReadHint')} />
      )}
      {versions.length > 0 && (
        <table role="table" className="release-table" ref={table} aria-label={t('releases.title')}>
          <thead>
            <tr>
              <th scope="col">{t('releases.version')}</th>
              <th scope="col">{t('releases.filterStatus')}</th>
              <th scope="col">{t('releases.progress')}</th>
              <th scope="col">{t('releases.startDate')}</th>
              <th scope="col">{t('releases.releaseDate')}</th>
              {canManage && <th scope="col" className="release-table-controls"><span className="sr-only">{t('releases.actionColumn')}</span></th>}
            </tr>
          </thead>
          <tbody role="rowgroup">
            {versions.map((version, index) => {
              const previous = versions[index - 1];
              const next = versions[index + 1];
              const afterNext = versions[index + 2];
              const transferId = version.transferId;
              const blockActions = transferId || transfers.some(item => item.id === version.id && !item.done);
              return (
                <tr role="row" key={version.id} data-version={version.id} className={drag && target === version.id ? 'release-drop' : undefined}
                  onDragOver={event => {
                    if (!drag || drag === version.id || !orderable) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = 'move';
                    setTarget(version.id);
                  }}
                  onDrop={event => {
                    if (!drag || !orderable) return;
                    event.preventDefault();
                    reorder(drag, version.id);
                    setDrag(undefined);
                    setTarget(undefined);
                  }}>
                  <th scope="row">
                    <div className="release-name">
                      <Link to={path + '/' + version.id}>{version.name}</Link>
                      {version.description && <p className="muted">{version.description}</p>}
                      {canReadTransfers && transferId && !transfers.some(item => item.transferId === transferId) &&
                        <VersionTransferProgress key={transferId} projectId={project.id} transferId={transferId}
                          canRetry={canManage} completed={refresh} />}
                    </div>
                  </th>
                  <td><VersionStatus version={version} /></td>
                  <td><VersionProgress progress={version.progress} /></td>
                  <td>
                    <span className="release-mobile-label">{t('releases.startDate')}</span>
                    <VersionDate value={version.startDate} />
                  </td>
                  <td>
                    <span className="release-mobile-label">{t('releases.releaseDate')}</span>
                    <VersionDate value={version.releaseDate} />
                    <Overdue version={version} />
                  </td>
                  {canManage && <td className="release-table-controls">
                    {!blockActions && <VersionActions version={version} choose={action => startEditor({action, version})}>
                      {hasOrdering && (
                        <div className="release-order" draggable={orderable}
                          onDragStart={event => {
                            event.dataTransfer.setData('text/plain', version.id);
                            event.dataTransfer.effectAllowed = 'move';
                            setDrag(version.id);
                          }}
                          onDragEnd={() => {setDrag(undefined); setTarget(undefined);}}>
                          <button className="icon-btn" type="button" data-direction="up" disabled={task.busy || !previous}
                            aria-label={t('releases.moveUp', {name: version.name})} title={t('releases.moveUp', {name: version.name})}
                            onClick={() => previous && reorder(version.id, previous.id, 'up')}><Icon name="down" /></button>
                          <button className="icon-btn" type="button" data-direction="down" disabled={task.busy || !next || (!afterNext && displayed.hasMore)}
                            aria-label={t('releases.moveDown', {name: version.name})} title={t('releases.moveDown', {name: version.name})}
                            onClick={() => reorder(version.id, afterNext?.id ?? null, 'down')}><Icon name="down" /></button>
                        </div>
                      )}
                    </VersionActions>}
                  </td>}
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {result.hasMore && <More busy={result.busy} more={result.more} />}
      {editor && <VersionDialog projectId={project.id} request={editor} close={() => setEditor(undefined)} saved={() => {
        setEditor(undefined);
        setSuccess('releases.saved');
        refresh();
      }} queued={(job, name) => {
        updateTransfers(items => [...items, {...job, name}]);
        setEditor(undefined);
        refresh();
      }} />}
    </section>
  );
}
