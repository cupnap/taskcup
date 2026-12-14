import { useState, type FormEvent } from 'react';
import {
  createVersionSchema, deleteVersionSchema, mergeVersionSchema, releaseVersionSchema, updateVersionSchema,
  type ReleaseVersion, type VersionTransfer,
} from '@taskcup/shared';
import { command, send } from '../../client';
import { useText } from '../../i18n';
import { Field, Input, Notice } from '../../ui/components';
import { DateInput } from '../../ui/DateInput';
import { useTask } from '../../ui/hooks';
import { IssueDialog } from '../issues/common';
import { issueFormText } from '../issues/api';
import { projectVersionsPath, VersionPicker } from './VersionPicker';
import type { VersionAction } from './version-ui';

export type VersionDialogRequest = {action: 'create'} | {action: VersionAction; version: ReleaseVersion};

export function VersionDialog({projectId, request, close, saved, queued}: {
  projectId: string;
  request: VersionDialogRequest;
  close: () => void;
  saved: (result: ReleaseVersion) => void;
  queued: (job: VersionTransfer, name: string) => void;
}) {
  return request.action === 'create' || request.action === 'edit'
    ? <VersionFields projectId={projectId} version={'version' in request ? request.version : undefined} close={close} saved={saved} />
    : <VersionOperation projectId={projectId} action={request.action} version={request.version}
        close={close} saved={saved} queued={queued} />;
}

function VersionFields({projectId, version, close, saved}: {
  projectId: string;
  version?: ReleaseVersion;
  close: () => void;
  saved: (result: ReleaseVersion) => void;
}) {
  const {t} = useText();
  const task = useTask();
  const action = version ? 'edit' : 'create';
  const endpoint = projectVersionsPath(projectId);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (task.busy) return;
    const data = new FormData(event.currentTarget);
    const body = {
      name: issueFormText(data, 'name'),
      description: issueFormText(data, 'description'),
      startDate: issueFormText(data, 'startDate') || null,
      releaseDate: issueFormText(data, 'releaseDate') || null,
    };
    void task.run(async () => {
      const result = version
        ? await send<ReleaseVersion>(endpoint + '/' + version.id, 'PATCH', updateVersionSchema, body)
        : await send<ReleaseVersion>(endpoint, 'POST', createVersionSchema, body);
      saved(result);
    });
  }
  return (
    <IssueDialog title={t(`releases.${action}`)} close={() => {if (!task.busy) close();}}>
      <form className="stack" onSubmit={submit}>
        <Input label={t('releases.name')} name="name" defaultValue={version?.name} maxLength={120} data-initial-focus required />
        <Field label={t('releases.description')}>
          <textarea name="description" rows={3} defaultValue={version?.description} maxLength={4000} />
        </Field>
        <div className="field-row">
          <DateInput label={t('releases.startDate')} name="startDate" defaultValue={version?.startDate ?? undefined} />
          <DateInput label={t('releases.releaseDate')} name="releaseDate" defaultValue={version?.releaseDate ?? undefined} />
        </div>
        <Notice error={task.error} />
        <div className="button-row">
          <button className="btn primary" disabled={task.busy}>{t(version ? 'issues.save' : 'releases.create')}</button>
          <button type="button" className="btn" disabled={task.busy} onClick={close}>{t('issues.cancel')}</button>
        </div>
      </form>
    </IssueDialog>
  );
}

type Operation = Exclude<VersionAction, 'edit'>;
const prompts = {
  release: 'releases.releasePrompt',
  unrelease: 'releases.unreleasePrompt',
  archive: 'releases.archivePrompt',
  unarchive: 'releases.unarchivePrompt',
  merge: 'releases.mergePrompt',
  delete: 'releases.deletePrompt',
} as const;

function VersionOperation({projectId, version, action, saved, close, queued}: {
  projectId: string;
  version: ReleaseVersion;
  action: Operation;
  saved: (result: ReleaseVersion) => void;
  queued: (job: VersionTransfer, name: string) => void;
  close: () => void;
}) {
  const {t} = useText();
  const task = useTask();
  const [move, setMove] = useState(false);
  const [target, setTarget] = useState<string[]>([]);
  const updatePath = projectVersionsPath(projectId) + '/' + version.id;
  const targetId = target[0];
  const needsTarget = action === 'merge' || action === 'release' && move;
  const showsTarget = needsTarget || action === 'delete';
  const today = new Date().toISOString().slice(0, 10);
  const actualDate = version.releaseDate ?? (version.startDate && version.startDate > today ? version.startDate : today);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (task.busy || needsTarget && !targetId) return;
    const date = issueFormText(new FormData(event.currentTarget), 'releaseDate');
    void task.run(async () => {
      if (action === 'delete') {
        const job = await send<VersionTransfer>(updatePath, 'DELETE', deleteVersionSchema, {targetId});
        queued(job, version.name);
      } else if (action === 'merge') {
        const job = await send<VersionTransfer>(updatePath + '/merge', 'POST', mergeVersionSchema, {targetId});
        queued(job, version.name);
      } else if (action === 'release') {
        const result = await send<ReleaseVersion | VersionTransfer>(updatePath + '/release', 'POST', releaseVersionSchema, {
          releaseDate: date, moveToId: move ? targetId : undefined,
        });
        if ('state' in result) queued(result, version.name);
        else saved(result);
      } else {
        saved(await command<ReleaseVersion>(updatePath + '/' + action, 'POST', {}));
      }
    });
  }
  return (
    <IssueDialog title={t(`releases.${action}`)} close={() => {if (!task.busy) close();}}>
      <form className="stack" onSubmit={submit}>
        <p>{t(prompts[action], {name: version.name})}</p>
        {action === 'release' && (
          <>
            <DateInput label={t('releases.releaseDate')} name="releaseDate" required autoFocus
              min={version.startDate ?? undefined} defaultValue={actualDate} />
            <Field label={t('releases.unfinishedIssues')}>
              <select value={move ? 'move' : 'keep'} onChange={event => setMove(event.target.value === 'move')}>
                <option value="keep">{t('releases.releaseKeep')}</option>
                <option value="move">{t('releases.releaseMove')}</option>
              </select>
            </Field>
          </>
        )}
        {showsTarget && (
          <VersionPicker projectId={projectId} label={t('releases.targetVersion')} value={target} onChange={setTarget}
            status={action === 'release' ? 'unreleased' : undefined} exclude={version.id} autoFocus={action === 'merge'} />
        )}
        <Notice error={task.error} />
        <div className="button-row">
          <button className={'btn ' + (action === 'delete' ? 'release-danger' : 'primary')}
            disabled={task.busy || needsTarget && !targetId}>{t(`releases.${action}`)}</button>
          <button className="btn" type="button" disabled={task.busy} onClick={close} data-initial-focus={action === 'delete' ? '' : undefined}>{t('issues.cancel')}</button>
        </div>
      </form>
    </IssueDialog>
  );
}
