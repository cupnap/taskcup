import {useEffect} from 'react';
import type {ComponentTransfer} from '@taskcup/shared';
import {command} from '../../client';
import {useText} from '../../i18n';
import {Notice} from '../../ui/components';
import {useResource, useTask} from '../../ui/hooks';

const polling = {
  interval: 1500,
  until: (value: ComponentTransfer | undefined) => value?.state === 'completed' || value?.state === 'failed',
};

export function TransferProgress({path, transferId, initial, completed, dismiss}: {
  path: string; transferId: string; initial?: ComponentTransfer; completed: () => void; dismiss?: () => void;
}) {
  const {t} = useText();
  const statusPath = path + '/transfers/' + transferId;
  const status = useResource<ComponentTransfer>(statusPath, polling);
  const task = useTask();
  const transfer = status.data ?? initial;
  const done = transfer?.state === 'completed';
  useEffect(() => {
    if (done) completed();
  }, [done, completed]);
  return <div className="component-transfer">
    <span role="status">{t(transfer?.state === 'running' ? 'components.transferProgress'
      : transfer?.state === 'failed' ? 'components.transferFailed'
      : done ? 'components.transferCompleted' : 'components.transferQueued')}</span>
    {transfer?.state === 'failed' && <button type="button" className="text-btn" disabled={task.busy} onClick={() => {
      void task.run(async () => {
        await command(statusPath + '/retry');
        status.refresh();
      });
    }}>{t('components.transferRetry')}</button>}
    {done && dismiss && <button type="button" className="text-btn" onClick={dismiss}>{t('components.transferDismiss')}</button>}
    <Notice error={task.error ?? status.error} />
  </div>;
}
