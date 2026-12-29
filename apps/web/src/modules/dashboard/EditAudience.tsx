import {useRef} from 'react';
import type {Dashboard} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {IssueDialog} from '../issues/common';
import {copyDashboard, updateDashboardDefault} from './api';

export type EditIntent = 'edit' | 'add';

export function editRequest(state: unknown): EditIntent | undefined {
  if (typeof state !== 'object' || state === null || !('dashboardEdit' in state)) return undefined;
  return state.dashboardEdit === 'edit' || state.dashboardEdit === 'add' ? state.dashboardEdit : undefined;
}

export function EditAudience({dashboard, label, close, copied, everyone}: {
  dashboard: Dashboard; label: string; close: () => void; copied: (id: string) => void; everyone?: () => void;
}) {
  const {t} = useText();
  const task = useTask();
  const copyId = useRef<string>(undefined);
  function personalize() {
    void task.run(async () => {
      const name = dashboard.system ? t('dashboard.mine') : t('dashboard.copyName', {name: label.slice(0, 100)});
      copyId.current ??= (await copyDashboard(dashboard.id, {name})).id;
      await updateDashboardDefault(copyId.current);
      copied(copyId.current);
    });
  }
  return <IssueDialog title={t(everyone ? 'dashboard.editFor' : 'dashboard.editOwn')} close={close}>
    <div className="stack dashboard-dialog-form">
      <p className="muted dashboard-audience-hint">{t(dashboard.system ? 'dashboard.sharedHint' : 'dashboard.foreignHint')}</p>
      <div className="dashboard-audience">
        <button type="button" data-initial-focus disabled={task.busy} onClick={personalize}>
          <Icon name="profile" />
          <span><b>{t('dashboard.forMe')}</b><small>{t('dashboard.forMeHint')}</small></span>
        </button>
        {everyone && <button type="button" disabled={task.busy} onClick={everyone}>
          <Icon name="users" />
          <span><b>{t('dashboard.forEveryone')}</b><small>{t('dashboard.forEveryoneHint')}</small></span>
        </button>}
      </div>
      <Notice error={task.error} />
      <div className="dashboard-dialog-actions">
        <button className="btn" type="button" onClick={close}>{t('workspace.cancel')}</button>
      </div>
    </div>
  </IssueDialog>;
}
