import { useState, type DragEvent, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import type { ReleaseVersion, ReleaseVersionOption, VersionTransfer } from '@taskcup/shared';
import { useText } from '../../i18n';
import { Field, Input, Loading, Notice } from '../../ui/components';
import { DateInput } from '../../ui/DateInput';
import { usePages, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { issueFormText, projectPath } from '../issues/api';
import { IssueDialog, More } from '../issues/common';
import { projectVersionsPath } from '../releases/VersionPicker';
import { createBoardRelease, createProjectVersion, useBoardVersions } from './api';

type VersionList = ReturnType<typeof useBoardVersions>;

export function BacklogVersions({projectId, versions, filter, onFilter, onDrop, onCreate}: {
  projectId: string;
  versions: VersionList;
  filter?: string;
  onFilter: (id?: string) => void;
  onDrop?: (id: string | null) => void;
  onCreate?: () => void;
}) {
  const {t, number} = useText();
  const [dropTarget, setDropTarget] = useState<string>();
  const entries = versions.items.filter(({archived}) => !archived);

  function dropProps(id: string | null) {
    if (!onDrop) return {};
    const target = id ?? 'none';
    return {
      'data-accepts-version-drop': true,
      'data-version-drop-target': dropTarget === target || undefined,
      onDragOver(event: DragEvent<HTMLButtonElement>) {
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        setDropTarget(target);
      },
      onDragLeave() { setDropTarget(undefined); },
      onDrop(event: DragEvent<HTMLButtonElement>) {
        event.preventDefault();
        setDropTarget(undefined);
        onDrop?.(id);
      },
    };
  }

  return (
    <aside className="backlog-epics backlog-versions" aria-label={t('boards.versions.title')}>
      <div className="backlog-epics-heading backlog-versions-heading">
        <Icon name="flag" />
        <h2>{t('boards.versions.title')}</h2>
        {onCreate && <button type="button" className="icon-btn" onClick={onCreate} aria-label={t('boards.versions.create')}>
          <Icon name="plus" />
        </button>}
      </div>
      <Notice error={versions.error} />
      <div className="backlog-epic-list">
        <button type="button" className="backlog-epic-filter" aria-pressed={!filter} onClick={() => onFilter()}>
          {t('boards.versions.all')}
        </button>
        <button type="button" className="backlog-epic-filter" aria-pressed={filter === 'none'} onClick={() => onFilter('none')}
          {...dropProps(null)}>
          {t('boards.versions.none')}
        </button>
        {entries.map(({id, name, progress, released, transferId}) => {
          const total = progress.todo + progress.inProgress + progress.done;
          const done = number(progress.done);
          const count = number(total);
          return (
            <button type="button" className="backlog-epic-filter backlog-epic-entry" key={id}
              aria-pressed={filter === id} onClick={() => onFilter(filter === id ? undefined : id)}
              {...(!transferId && dropProps(id))}>
              <strong>{name}</strong>
              {released && <span className="backlog-version-status">{t('boards.versions.released')}</span>}
              <span className="backlog-epic-progress">
                <progress value={progress.done} max={Math.max(total, 1)}
                  aria-label={t('boards.versions.progress', {done, total: count})} />
                <span aria-hidden="true">{t('boards.backlog.epicFraction', {done, total: count})}</span>
              </span>
            </button>
          );
        })}
        {!entries.length && (versions.busy ? <Loading />
          : !versions.error && !versions.hasMore && <p className="backlog-epics-empty">{t('boards.versions.empty')}</p>)}
      </div>
      {versions.hasMore && <More busy={versions.busy} more={versions.more} />}
      <Link className="backlog-versions-link" to={projectPath(projectId) + '/releases'}>{t('boards.versions.openReleases')}</Link>
    </aside>
  );
}

export function BacklogVersionDialog({projectId, onAssign, close}: {
  projectId: string;
  onAssign: (id: string | null) => void;
  close: () => void;
}) {
  const {t} = useText();
  const versions = usePages<ReleaseVersionOption>(projectVersionsPath(projectId) + '/options');
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const selected = issueFormText(new FormData(event.currentTarget), 'version');
    if (selected) onAssign(selected === 'none' ? null : selected);
  }
  return (
    <IssueDialog title={t('boards.versions.assign')} close={close}>
      <form className="backlog-dialog-form" onSubmit={submit}>
        <Field label={t('boards.versions.version')}>
          <select name="version" defaultValue="" autoFocus required>
            <option value="" disabled>{t('boards.versions.choose')}</option>
            <option value="none">{t('boards.versions.none')}</option>
            {versions.items.map(({id, name}) => (
              <option value={id} key={id}>{name}</option>
            ))}
          </select>
        </Field>
        <Notice error={versions.error} />
        {versions.hasMore && <More busy={versions.busy} more={versions.more} />}
        <div className="button-row backlog-dialog-actions">
          <button className="btn" type="button" onClick={close}>{t('issues.cancel')}</button>
          <button className="btn primary" type="submit">{t('boards.versions.assign')}</button>
        </div>
      </form>
    </IssueDialog>
  );
}

export function BoardVersionEditor(props: {
  projectId: string;
  close: () => void;
} & (
  {boardId: string; queued: (job: VersionTransfer, name: string) => void} |
  {boardId?: undefined; saved: (version: ReleaseVersion) => void}
)) {
  const {projectId, boardId, close} = props;
  const {t} = useText();
  const task = useTask();
  const title = t(boardId ? 'boards.versions.release' : 'boards.versions.create');
  const today = new Date();
  const localDate = new Date(today.getTime() - today.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (task.busy) return;
    const data = new FormData(event.currentTarget);
    const input = {
      name: issueFormText(data, 'name'),
      description: issueFormText(data, 'description'),
      startDate: issueFormText(data, 'startDate') || null,
      releaseDate: issueFormText(data, 'releaseDate') || null,
    };
    void task.run(async () => {
      if (props.boardId !== undefined) props.queued(await createBoardRelease(props.boardId, input), input.name);
      else props.saved(await createProjectVersion(projectId, input));
      close();
    });
  }
  return (
    <IssueDialog title={title} close={() => {if (!task.busy) close();}}>
      <form className="backlog-dialog-form" onSubmit={submit}>
        {boardId && <p className="muted">{t('boards.versions.releaseHelp')}</p>}
        <Input label={t('boards.versions.name')} name="name" maxLength={120} required autoFocus />
        <Field label={t('boards.versions.description')}>
          <textarea name="description" rows={3} maxLength={4000} />
        </Field>
        <div className="field-row">
          {!boardId && <DateInput label={t('boards.backlog.startDate')} name="startDate" />}
          <DateInput label={t('boards.versions.date')} name="releaseDate" required={!!boardId}
            defaultValue={boardId ? localDate : undefined} />
        </div>
        <Notice error={task.error} />
        <div className="button-row backlog-dialog-actions">
          <button className="btn" type="button" onClick={close} disabled={task.busy}>{t('issues.cancel')}</button>
          <button className="btn primary" type="submit" disabled={task.busy}>{title}</button>
        </div>
      </form>
    </IssueDialog>
  );
}
