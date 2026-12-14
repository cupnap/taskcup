import {useState} from 'react';
import {
  componentMergeSchema, type ComponentOption, type ComponentTransfer, type ProjectComponent,
} from '@taskcup/shared';
import {command, send} from '../../client';
import {useText} from '../../i18n';
import {Field, Loading, Notice} from '../../ui/components';
import {usePages, useTask} from '../../ui/hooks';
import {Dialog} from '../issue-config/controls';
import {More} from '../issues/common';

type ComponentDialog = {
  path: string; component: ProjectComponent; close: () => void; queued: (job: ComponentTransfer) => void;
};

export function MergeComponent({path, component, close, queued}: ComponentDialog) {
  const {t} = useText();
  const task = useTask();
  const [targetId, setTarget] = useState('');
  const list = usePages<ComponentOption>(path + '/options');
  const choices = list.items.filter(item => item.id !== component.id);
  return <Dialog title={t('components.mergeTitle', {name: component.name})} close={close} busy={task.busy}>
    <form className="component-form" onSubmit={event => {
      event.preventDefault();
      if (!targetId || task.busy) return;
      void task.run(async () => {
        const job = await send<ComponentTransfer>(path + '/' + component.id + '/merge', 'POST', componentMergeSchema, {targetId});
        queued(job);
      });
    }}>
      <p>{t('components.mergeHelp')}</p>
      <Field label={t('components.target')}>
        <select value={targetId} required onChange={event => setTarget(event.currentTarget.value)} data-initial-focus>
          <option value="">{t('components.chooseTarget')}</option>
          {choices.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </Field>
      {!list.loaded && !list.error && <Loading />}
      {list.hasMore && <More busy={list.busy} more={list.more} />}
      {list.loaded && !list.hasMore && !choices.length && <p className="muted">{t('components.noTargets')}</p>}
      <Notice error={task.error ?? list.error} />
      <div className="component-form-actions">
        <button type="button" className="btn" onClick={close} disabled={task.busy}>{t('issues.cancel')}</button>
        <button type="submit" className="btn primary" disabled={task.busy || !targetId}>{t('components.merge')}</button>
      </div>
    </form>
  </Dialog>;
}

export function DeleteComponent({path, component, close, queued}: ComponentDialog) {
  const {t} = useText();
  const task = useTask();
  return <Dialog title={t('components.removeTitle', {name: component.name})} close={close} busy={task.busy}>
    <form className="component-form" onSubmit={event => {
      event.preventDefault();
      if (task.busy) return;
      void task.run(async () => {
        queued(await command<ComponentTransfer>(path + '/' + component.id, 'DELETE'));
      });
    }}>
      <p>{t('components.removeHelp')}</p>
      <Notice error={task.error} />
      <div className="component-form-actions">
        <button type="button" className="btn" onClick={close} disabled={task.busy} data-initial-focus>{t('issues.cancel')}</button>
        <button type="submit" className="btn component-delete" disabled={task.busy}>{t('components.remove')}</button>
      </div>
    </form>
  </Dialog>;
}
