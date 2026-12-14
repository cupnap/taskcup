import {useEffect, useState} from 'react';
import {customFieldTransferRequestSchema, type CustomFieldOption, type CustomFieldTransfer, type CustomFieldTransferRequest} from '@taskcup/shared';
import {command, send} from '../../client';
import {useText} from '../../i18n';
import {Field, Notice} from '../../ui/components';
import {usePages, useResource, useTask} from '../../ui/hooks';
import {IssueDialog} from '../issues/common';
import {PageControls} from './values';

export function DeleteFieldValues({path, fieldId, request, name, choices = [], close, queued}: {
  path: string; fieldId: string; request: CustomFieldTransferRequest; name: string;
  choices?: readonly CustomFieldOption[]; close: () => void; queued: (job: CustomFieldTransfer) => void;
}) {
  const {t} = useText();
  const task = useTask();
  const [target, setTarget] = useState('');
  const option = request.operation === 'delete-option';
  const context = request.operation === 'delete-context';
  const title = option ? t('customfields.removeOption', {name}) : t(context ? 'customfields.deleteContext' : 'customfields.deleteField');
  return <IssueDialog title={title} close={() => { if (!task.busy) close(); }}>
    <form className="stack" onSubmit={event => {
      event.preventDefault();
      const input = request.operation === 'delete-field' ? request : {...request, targetId: target || null};
      void task.run(async () => {
        const job = await send<CustomFieldTransfer>(path + '/' + fieldId + '/transfers', 'POST', customFieldTransferRequestSchema, input);
        queued(job);
      });
    }}>
      <p>{t(option ? 'customfields.deleteOptionConfirm' : context ? 'customfields.deleteContextConfirm' : 'customfields.deleteConfirm', {name})}</p>
      {(option || context) && <Field label={t('customfields.replacement')}>
        <select value={target} onChange={event => setTarget(event.currentTarget.value)}>
          <option value="">{t('customfields.clearValues')}</option>
          {choices.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </Field>}
      <Notice error={task.error}/>
      <div className="issue-actions issue-actions-end">
        <button type="button" className="btn" disabled={task.busy} onClick={close}>{t('issues.cancel')}</button>
        <button className="btn issue-delete-button" type="submit" disabled={task.busy}>{t('issues.delete')}</button>
      </div>
    </form>
  </IssueDialog>;
}

const polling = {
  interval: 1500,
  until: (job: CustomFieldTransfer | undefined) => job?.state === 'completed' || job?.state === 'failed',
};

function TransferStatus({job, path, reload, dismiss}: {
  job: CustomFieldTransfer; path: string; reload: () => void; dismiss: () => void;
}) {
  const {t, number} = useText();
  const task = useTask();
  const statusPath = path + '/transfers/' + job.id;
  const status = useResource<CustomFieldTransfer>(statusPath, polling);
  const current = status.data ?? job;
  const completed = current.state === 'completed';
  const knownProgress = current.processed != null && current.total != null;
  useEffect(() => {
    if (completed) reload();
  }, [completed, reload]);
  return <div className="cf-transfer">
    <span role="status">{t(!knownProgress && current.state === 'running' ? 'customfields.transfer.runningUnknown'
      : !knownProgress && current.state === 'failed' ? 'customfields.transfer.failedUnknown'
      : `customfields.transfer.${current.state}`, {
      processed: number(current.processed ?? 0), total: number(current.total ?? 0),
    })}</span>
    {(current.state === 'queued' || current.state === 'running') && <progress aria-label={t('customfields.transferProgress')}
      value={knownProgress ? current.processed ?? undefined : undefined} max={Math.max(1, current.total ?? 0)}/>}
    {current.state === 'failed' && <button type="button" className="btn" disabled={task.busy} onClick={() => {
      void task.run(async () => {
        await command(statusPath + '/retry');
        status.refresh();
      });
    }}>{t('customfields.transferRetry')}</button>}
    {completed && <button type="button" className="text-btn" onClick={dismiss}>{t('issues.close')}</button>}
    <Notice error={task.error ?? status.error}/>
  </div>;
}

export function FieldTransfers({path, latest, reload, dismiss}: {
  path: string; latest?: CustomFieldTransfer; reload: () => void; dismiss: () => void;
}) {
  const list = usePages<CustomFieldTransfer>(path + '/transfers');
  // Keep jobs visible on this screen when they move out of the active page.
  const [seen, setSeen] = useState<CustomFieldTransfer[]>([]);
  useEffect(() => {
    setSeen(previous => {
      const fresh = list.items.filter(item => !previous.some(job => job.id === item.id));
      return fresh.length ? [...previous, ...fresh] : previous;
    });
  }, [list.items]);
  const shown = latest ? [latest, ...seen.filter(item => item.id !== latest.id)] : seen;
  const [dismissed, hide] = useState<string[]>([]);
  return <>
    {shown.filter(job => !dismissed.includes(job.id)).map(job => <TransferStatus key={job.id} job={job} path={path}
      reload={reload} dismiss={() => {
        if (job.id === latest?.id) dismiss();
        hide(previous => [...previous, job.id]);
      }}/>)}
    <Notice error={list.error}/>
    <PageControls result={list}/>
  </>;
}
