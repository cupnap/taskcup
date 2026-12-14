import {useState} from 'react';
import {filterSubscriptionSettingsSchema, type FilterSubscriptionSettings} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Input, Loading, Notice, Title} from '../../ui/components';
import {useResource, useTask} from '../../ui/hooks';

const path = '/admin/filter-subscriptions';

function GroupSubscriptionLimits({initial, reload}: {initial:FilterSubscriptionSettings;reload:()=>void}) {
  const {t} = useText();
  const [saved,setSaved] = useState(initial);
  const [minutes,setMinutes] = useState(String(initial.minIntervalMinutes));
  const [count,setCount] = useState(String(initial.maxPerOwner));
  const task = useTask();
  const draft = filterSubscriptionSettingsSchema.safeParse({
    version:saved.version,minIntervalMinutes:Number(minutes),maxPerOwner:Number(count),
  });
  const changed = draft.success && (draft.data.minIntervalMinutes !== saved.minIntervalMinutes || draft.data.maxPerOwner !== saved.maxPerOwner);

  return <form aria-label={t('query.subscriptionAdminTitle')} className="query-panel query-subscription-limits" onSubmit={event => {
    event.preventDefault();
    if (!changed || task.busy) return;
    void task.run(async () => {
      setSaved(await send<FilterSubscriptionSettings>(path,'PATCH',filterSubscriptionSettingsSchema,draft.data));
    },'query.subscriptionLimitsSaved');
  }}>
    <Input required type="number" min={1} max={1440} step={1} label={t('query.subscriptionMinInterval')}
      hint="query.subscriptionMinIntervalHelp" value={minutes} onChange={event => setMinutes(event.target.value)} />
    <Input required type="number" min={1} max={10000} step={1} label={t('query.subscriptionPerOwner')}
      hint="query.subscriptionPerOwnerHelp" value={count} onChange={event => setCount(event.target.value)} />
    <Notice error={task.error} success={task.success} />
    <div className="button-row">
      <button className="btn primary" type="submit" disabled={task.busy || !changed}>{t('query.saveChanges')}</button>
      {task.error === 'FILTER_SUBSCRIPTION_SETTINGS_CHANGED' && <button className="btn" type="button"
        onClick={reload}>{t('query.subscriptionReloadLimits')}</button>}
    </div>
  </form>;
}

export function FilterSubscriptionAdministration() {
  const {t} = useText();
  const {user} = useSession();
  const allowed = !!user?.actions?.includes('query.subscriptions.admin');
  const settings = useResource<FilterSubscriptionSettings>(allowed ? path : null);
  return <section className="query-page query-subscription-page">
    <Title title={t('query.subscriptionAdminTitle')} />
    {!allowed ? <Notice error="FORBIDDEN" /> : <>
      {settings.error && <>
        <Notice error={settings.error} />
        <button className="btn" type="button" onClick={settings.refresh}>{t('query.subscriptionReloadLimits')}</button>
      </>}
      {!settings.data && !settings.error && <Loading />}
      {settings.data && <GroupSubscriptionLimits key={settings.data.version} initial={settings.data} reload={settings.refresh} />}
    </>}
  </section>;
}
