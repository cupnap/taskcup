import { useEffect, useRef } from 'react';
import type { VersionTransfer } from '@taskcup/shared';
import { command } from '../../client';
import { useText } from '../../i18n';
import { Notice } from '../../ui/components';
import { useResource, useTask } from '../../ui/hooks';
import { projectVersionsPath } from './VersionPicker';
import './style.css';

const polling = {
  interval: 1500,
  until: (job: VersionTransfer | undefined) => job?.state === 'completed' || job?.state === 'failed',
};
const messages = {
  queued: 'releases.transferQueued',
  running: 'releases.transferRunning',
  failed: 'releases.transferFailed',
  completed: 'releases.transferCompleted',
} as const;

export function VersionTransferProgress({projectId, transferId, name, focus, canRetry, completed, dismiss}: {
  projectId: string;
  transferId: string;
  name?: string;
  focus?: boolean;
  canRetry: boolean;
  completed: () => void;
  dismiss?: () => void;
}) {
  const {t} = useText();
  const path = projectVersionsPath(projectId) + '/transfers/' + transferId;
  const status = useResource<VersionTransfer>(path, polling);
  const task = useTask();
  const message = useRef<HTMLSpanElement>(null);
  const notified = useRef(false);
  const state = status.data?.state;
  const done = state === 'completed';
  useEffect(() => {
    if (focus) message.current?.focus();
  }, [focus]);
  useEffect(() => {
    if (done && !notified.current) {
      notified.current = true;
      completed();
    }
  }, [done, completed]);

  return <div className="release-transfer notice" data-state={state ?? 'queued'}>
    <span ref={message} tabIndex={focus ? -1 : undefined} role="status">
      {name && <><strong>{name}</strong>{' '}</>}{t(messages[state ?? 'queued'])}
    </span>
    {state === 'failed' && canRetry && <button type="button" className="btn" disabled={task.busy} onClick={() => {
      void task.run(async () => {
        await command(path + '/retry');
        status.refresh();
      });
    }}>{t('workspace.retry')}</button>}
    {done && dismiss && <button type="button" className="btn" onClick={dismiss}>{t('issues.close')}</button>}
    <Notice error={task.error ?? status.error} />
  </div>;
}
