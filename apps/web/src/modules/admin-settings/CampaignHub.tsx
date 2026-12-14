import {useEffect, useId, useRef, useState} from 'react';
import {useSearchParams} from 'react-router-dom';
import {idSchema, type OnboardingRecord} from '@taskcup/shared';
import {command} from '../../client';
import {useText} from '../../i18n';
import {EmptyState, Loading, Notice} from '../../ui/components';
import {usePages, useResource, useTask} from '../../ui/hooks';
import {campaignPath, CampaignEditor, CampaignStatus} from './CampaignEditor';
const metrics = ['started','completed','skipped'] as const;
const audiences = {everyone:'audienceEveryone',group:'audienceGroups',role:'audienceRoles'} as const;

export function CampaignHub() {
  const {t,number} = useText();
  const [params, setParams] = useSearchParams();
  const [version,setVersion] = useState(0);
  const [created,setCreated] = useState<OnboardingRecord>();
  const [remove,setRemove] = useState<OnboardingRecord>();
  const [deleted,setDeleted] = useState(false);
  const createButton = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const selected = params.get('campaign');
  const valid = idSchema.safeParse(selected).success;
  const records = usePages<OnboardingRecord>(campaignPath,version);
  const detail = useResource<OnboardingRecord>(valid ? campaignPath+'/'+selected : null);
  const campaign = detail.data ?? (created?.id === selected ? created : undefined);

  function refresh() {
    setVersion(value => value+1);
  }
  function open(id?: string, replace = false) {
    const next = new URLSearchParams(params);
    if (id) next.set('campaign',id);
    else next.delete('campaign');
    setParams(next,{replace});
    if (!id) {
      setCreated(undefined);
      refresh();
      requestAnimationFrame(() => (trigger.current?.isConnected ? trigger.current : createButton.current)?.focus());
    }
  }
  if (selected && (selected === 'new' || campaign)) {
    return <CampaignEditor key={selected} record={campaign} justCreated={created?.id === selected} close={() => open()}
      created={record => {
        setCreated(record);
        open(record.id,true);
      }}/>;
  }
  if (selected) return <section className="panel site-settings-panel">
    <button type="button" className="btn" onClick={() => open()}>{t('admin-settings.campaignList')}</button>
    <Notice error={valid ? detail.error : 'NOT_FOUND'}/>
    {valid && (detail.error
      ? <button type="button" className="btn" onClick={detail.refresh}>{t('workspace.retry')}</button> : <Loading/>)}
  </section>;

  return <section className="panel site-settings-panel onboarding-hub">
    <div className="onboarding-panel-heading">
      <div>
        <h2>{t('admin-settings.campaigns')}</h2>
        <p className="muted">{t('admin-settings.campaignsHelp')}</p>
      </div>
      <button ref={createButton} type="button" className="btn primary" onClick={() => {
        setDeleted(false);
        open('new');
      }}>{t('admin-settings.newCampaign')}</button>
    </div>
    <Notice error={records.error} success={deleted ? 'admin-settings.campaignDeleted' : undefined}/>
    {!records.loaded && !records.error && <Loading/>}
    {records.error && <button type="button" className="btn" onClick={refresh}>{t('workspace.retry')}</button>}
    {records.loaded && !records.items.length && <EmptyState icon="settings" title={t('admin-settings.noCampaigns')}
      hint={t('admin-settings.noCampaignsHelp')}/>}
    {!!records.items.length && <ul className="onboarding-records" role="list">
      {records.items.map(record => <li key={record.id}>
        <div className="onboarding-record-heading">
          <div>
            <button className="text-btn onboarding-record-name" type="button" onClick={event => {
              trigger.current = event.currentTarget;
              setDeleted(false);
              open(record.id);
            }}>{record.name}</button>
            <div className="onboarding-record-subtitle">
              <span>{t(`admin-settings.${audiences[record.audience.kind]}`)}</span>
              <CampaignStatus record={record}/>
            </div>
          </div>
          <button type="button" className="btn" onClick={event => {
            trigger.current = event.currentTarget;
            setDeleted(false);
            setRemove(record);
          }}>{t('admin-settings.deleteCampaign')}</button>
        </div>
        <dl className="onboarding-record-metrics">
          {metrics.map(metric => <div key={metric}>
            <dt>{t(`admin-settings.${metric}`)}</dt>
            <dd data-testid={'onboarding-'+metric}>{number(record.metrics[metric])}</dd>
          </div>)}
        </dl>
      </li>)}
    </ul>}
    {records.hasMore && <button type="button" className="btn" disabled={records.busy} onClick={records.more}>{t('workspace.more')}</button>}
    {remove && <DeleteCampaign record={remove} close={success => {
      setRemove(undefined);
      if (success) {
        setDeleted(true);
        refresh();
      }
      requestAnimationFrame(() => (success ? createButton.current : trigger.current)?.focus());
    }}/>}
  </section>;
}

function DeleteCampaign({record,close}: {record: OnboardingRecord; close: (deleted: boolean) => void}) {
  const {t} = useText();
  const task = useTask();
  const title = useId();
  const description = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
    cancel.current?.focus();
  }, []);
  return <dialog className="site-onboarding" ref={dialog} aria-labelledby={title} aria-describedby={description}
    onCancel={event => {event.preventDefault(); if (!task.busy) close(false);}}>
    <h2 id={title}>{t('admin-settings.confirmCampaign',{name:record.name})}</h2>
    <p id={description}>{t('admin-settings.deleteCampaignHint')}</p>
    <Notice {...task}/>
    <div className="site-settings-actions">
      <button type="button" ref={cancel} className="btn" disabled={task.busy}
        onClick={() => close(false)}>{t('workspace.cancel')}</button>
      <button type="button" className="btn danger" disabled={task.busy} onClick={() => void task.run(async () => {
        await command(campaignPath+'/'+record.id+'?'+new URLSearchParams({revision:String(record.revision)}),'DELETE');
        close(true);
      })}>{t('admin-settings.deleteCampaign')}</button>
    </div>
  </dialog>;
}
