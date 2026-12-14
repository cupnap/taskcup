import {useEffect, useId, useRef, useState} from 'react';
import {Link} from 'react-router-dom';
import {
  filterSubscriptionVersionSchema, type FilterSubscription, type OwnedFilterSubscription, type ReceivedFilterSubscription,
} from '@taskcup/shared';
import {command, send} from '../../client';
import {useText, type MessageKey} from '../../i18n';
import {useSession} from '../../session';
import {Loading, Notice, Title} from '../../ui/components';
import {formatCalendarInput} from '../../ui/calendar-value';
import {usePages, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {IssueDialog, More} from '../issues/common';
import {HeaderContextSlot, WorkspaceBreadcrumbs} from '../workspace/header-context';
import {FilterSubscriptionForm, subscriptionWeekday, subscriptionWeekdays} from './FilterSubscriptionForm';

type View = {kind:'list'} | {kind:'new'} | {kind:'edit'; item:FilterSubscription};
export const mySubscriptionsUrl = '/search/subscriptions';
const subscriptionCollection = (id:string) => '/query/filters/'+encodeURIComponent(id)+'/subscriptions';
const subscriptionEndpoint = (path:string,item:FilterSubscription) => path+'/'+encodeURIComponent(item.id);

function SubscriptionRow({item, filter, edit, run, resume, remove, canGroup, busy, confirming, cancel}: {
  item:FilterSubscription;
  filter?:{id:string;name:string|null};
  edit?:()=>void;
  run?:()=>void;
  resume?:()=>void;
  remove?:()=>void;
  canGroup:boolean;
  busy:boolean;
  confirming:boolean;
  cancel:()=>void;
}) {
  const {t,locale,date,number} = useText();
  const cancelButton = useRef<HTMLButtonElement>(null);
  const removeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (confirming) cancelButton.current?.focus(); },[confirming]);
  const group = item.recipient.kind === 'group';
  const name = group ? item.groupName ?? t('query.unavailableTarget') : t('query.subscriptionPersonal');
  const unavailableGroup = group && (!canGroup || !item.groupName);
  const paused = !!item.pauseReason;
  const canResume = paused && !unavailableGroup;
  const schedule = item.schedule;
  const when = [
    t(`query.subscriptionCadence.${schedule.kind}`),
    schedule.kind === 'interval' ? t('query.subscriptionIntervalSummary',{minutes:number(schedule.minutes)}) : undefined,
    schedule.kind === 'weekly' ? subscriptionWeekdays.filter(day => schedule.days.includes(day))
      .map(day => subscriptionWeekday(day,locale,'short')).join(', ') : undefined,
    schedule.kind === 'monthly' ? (schedule.day === 'last' ? t('query.subscriptionLastDay') : number(schedule.day)) : undefined,
    'time' in schedule ? formatCalendarInput(schedule.time,'time',locale) : undefined,
    'timeZone' in schedule ? schedule.timeZone : undefined,
  ].filter(Boolean).join(' · ');

  return <li className="query-subscription-row">
    {filter && <h2 className="query-subscription-filter">{filter.name
      ? <Link to={'/search/filters/'+encodeURIComponent(filter.id)}>{filter.name}</Link>
      : t('query.subscriptionUnavailableFilter')}</h2>}
    <div className="query-subscription-recipient">
      <Icon name={group ? 'users' : 'profile'} />
      <strong>{name}</strong>
    </div>
    <p className="query-subscription-schedule">{when}{schedule.kind === 'cron' && <code>{schedule.expression}</code>}</p>
    <small className="query-subscription-results">{t(item.onlyWhenResults ? 'query.subscriptionOnlyResults' : 'query.subscriptionSendEmpty')}</small>
    {item.pauseReason && <p className="query-subscription-pause">
      <Icon name="warning" />{t(`query.subscriptionPauseReason.${item.pauseReason}`)}
    </p>}
    <dl className="query-subscription-timing">
      <div>
        <dt>{t('query.subscriptionNextRun')}</dt>
        <dd>{item.nextRunAt ? <time dateTime={item.nextRunAt}>{date(item.nextRunAt)}</time> : t('query.subscriptionNoNextRun')}</dd>
      </div>
      <div>
        <dt>{t('query.subscriptionLastRun')}</dt>
        <dd>{item.lastRunAt ? <time dateTime={item.lastRunAt} data-testid="subscription-last-run">{date(item.lastRunAt)}</time>
          : t('query.subscriptionNoLastRun')}</dd>
      </div>
    </dl>
    {confirming ? (
      <div className="query-subscription-confirm">
        <p>{t('query.subscriptionConfirmRemove',{name})}</p>
        <div className="button-row">
          <button ref={cancelButton} className="btn" type="button" disabled={busy} onClick={() => {
            cancel();
            // The row survives cancellation. Restore focus to the action when it is shown again.
            requestAnimationFrame(() => removeButton.current?.focus());
          }}>{t('workspace.cancel')}</button>
          <button className="text-btn danger" type="button" onClick={remove} disabled={busy}>{t('query.subscriptionRemove')}</button>
        </div>
      </div>
    ) : (edit || run || resume || remove) && (
      <div className="button-row query-subscription-row-actions">
        {canResume && resume && <button type="button" className="btn" onClick={resume} disabled={busy}>
          {t('query.subscriptionResume')}
        </button>}
        {run && !canResume && <button type="button" className="btn" onClick={run} disabled={busy || paused || unavailableGroup}>
          {t('query.subscriptionRunNow')}
        </button>}
        {edit && <button type="button" className="btn" onClick={edit} disabled={busy}>{t('query.subscriptionEdit')}</button>}
        {remove && <button ref={removeButton} type="button" className="text-btn danger" onClick={remove} disabled={busy}>
          {t('query.subscriptionDelete')}
        </button>}
      </div>
    )}
  </li>;
}

function useSubscriptionActions(changed:()=>void) {
  const task = useTask();
  const [confirm,setConfirm] = useState<string>();
  function mutate(action:()=>Promise<unknown>,message:MessageKey) {
    void task.run(async () => {
      await action();
      setConfirm(undefined);
      changed();
    },message);
  }
  function sendVersion(endpoint:string,item:FilterSubscription,action:'run'|'resume') {
    mutate(
      () => send(endpoint+'/'+action,'POST',filterSubscriptionVersionSchema,{version:item.version}),
      action === 'run' ? 'query.subscriptionQueued' : 'query.subscriptionResumed',
    );
  }
  return {
    ...task,
    confirm,
    cancel:() => {task.clear(); setConfirm(undefined);},
    runNow:(endpoint:string,item:FilterSubscription) => sendVersion(endpoint,item,'run'),
    resume:(endpoint:string,item:FilterSubscription) => sendVersion(endpoint,item,'resume'),
    remove:(endpoint:string,item:FilterSubscription) => {
      if (confirm !== item.id) {
        task.clear();
        setConfirm(item.id);
      } else mutate(
        () => command(endpoint+'?'+new URLSearchParams({version:String(item.version)}),'DELETE'),
        'query.subscriptionRemoved',
      );
    },
  };
}

function SubscriptionEmpty({help}: {help:MessageKey}) {
  const {t} = useText();
  return <div className="query-subscription-empty">
    <Icon name="mail" />
    <div><strong>{t('query.subscriptionEmpty')}</strong><p>{t(help)}</p></div>
  </div>;
}

function SubscriptionDialog({path, canGroup, close, refreshFilter}: {
  path:string;
  canGroup:boolean;
  close:()=>void;
  refreshFilter:()=>void;
}) {
  const {t} = useText();
  const [view,setView] = useState<View>({kind:'list'});
  const [version,setVersion] = useState(0);
  const [saveStatus,setSaveStatus] = useState<MessageKey>();
  const newButton = useRef<HTMLButtonElement>(null);
  const focusAfterMutation = useRef(false);
  const list = usePages<FilterSubscription>(path,version);
  const title = view.kind === 'list' ? 'query.subscriptionTitle'
    : view.kind === 'edit' ? 'query.subscriptionEditTitle' : 'query.subscriptionNew';

  const back = () => setView({kind:'list'});
  const reload = () => setVersion(current => current+1);
  const actions = useSubscriptionActions(() => {
    focusAfterMutation.current = true;
    reload();
    refreshFilter();
  });
  useEffect(() => {
    if (view.kind === 'list') newButton.current?.focus();
  },[view.kind]);
  useEffect(() => {
    if (!actions.busy && focusAfterMutation.current) {
      focusAfterMutation.current = false;
      newButton.current?.focus();
    }
  },[actions.busy]);

  return <IssueDialog title={t(title)} close={close}>
    {view.kind !== 'list' ? <FilterSubscriptionForm
      path={path} canGroup={canGroup} current={view.kind === 'edit' ? view.item : undefined}
      close={() => {reload(); back();}} saved={() => {
        setSaveStatus(view.kind === 'edit' ? 'query.subscriptionSaved' : 'query.subscriptionCreated');
        reload();
        refreshFilter();
        back();
      }}
    /> : <div className="query-subscription-list">
      <div className="query-subscription-toolbar">
        <button ref={newButton} type="button" className="btn primary" data-initial-focus disabled={actions.busy}
          onClick={() => {actions.cancel(); setSaveStatus(undefined); setView({kind:'new'});}}>
          <Icon name="plus" />{t('query.subscriptionNew')}
        </button>
        <p>{t('query.subscriptionVerified')} <Link to="/profile#notifications" onClick={close}>{t('query.subscriptionEmailSettings')}</Link></p>
        <Link to={mySubscriptionsUrl} onClick={close}>{t('query.subscriptionMine')}</Link>
      </div>
      <Notice error={list.error ?? actions.error} success={saveStatus ?? actions.success} />
      {(list.error || actions.error === 'FILTER_SUBSCRIPTION_CHANGED') && <button type="button" className="btn"
        onClick={() => {actions.cancel(); reload();}}>{t('query.subscriptionReload')}</button>}
      {!list.loaded && !list.error && <Loading />}
      {list.loaded && !list.items.length && <SubscriptionEmpty help="query.subscriptionEmptyHelp" />}
      {list.items.length > 0 && <ul>
        {list.items.map(item => {
          const endpoint = subscriptionEndpoint(path,item);
          return <SubscriptionRow key={item.id} item={item} canGroup={canGroup} busy={actions.busy}
            confirming={actions.confirm === item.id} cancel={actions.cancel}
            edit={() => {actions.cancel(); setSaveStatus(undefined); setView({kind:'edit',item});}}
            run={() => {setSaveStatus(undefined); actions.runNow(endpoint,item);}}
            resume={() => {setSaveStatus(undefined); actions.resume(endpoint,item);}}
            remove={() => {setSaveStatus(undefined); actions.remove(endpoint,item);}} />;
        })}
      </ul>}
      {list.hasMore && <More more={list.more} busy={list.busy} />}
    </div>}
  </IssueDialog>;
}

export function OwnedFilterSubscriptions() {
  const {t} = useText();
  const {user} = useSession();
  const canRead = !!user?.actions?.includes('query.subscriptions.read');
  const canWrite = !!user?.actions?.includes('query.subscriptions.write');
  const guest = !!user && 'guest' in user && user.guest === true;
  const canGroup = !guest && !!user?.actions?.includes('permission-directory.subscriptions.manage');
  const [version,setVersion] = useState(0);
  const list = usePages<OwnedFilterSubscription>(canRead ? '/query/subscriptions' : null,version);
  const reload = () => setVersion(current => current+1);
  const searchLink = useRef<HTMLAnchorElement>(null);
  const actions = useSubscriptionActions(() => {
    reload();
    searchLink.current?.focus();
  });
  return <section className="query-page query-subscription-page" data-testid="owned-filter-subscriptions">
    <HeaderContextSlot><WorkspaceBreadcrumbs section="query.subscriptionMine" /></HeaderContextSlot>
    <Title title={t('query.subscriptionMine')}>
      <div className="button-row">
        <Link className="btn" to="/search" ref={searchLink}>{t('query.title')}</Link>
        <Link className="btn" to="/profile#notifications">{t('query.subscriptionEmailSettings')}</Link>
      </div>
    </Title>
    {!canRead ? <Notice error="FORBIDDEN" /> : <><div className="query-subscription-list">
      <Notice error={list.error ?? actions.error} success={actions.success} />
      {(list.error || actions.error) && <button type="button" className="btn"
        onClick={() => {actions.cancel(); reload();}}>{t('query.subscriptionReload')}</button>}
      {!list.loaded && !list.error && <Loading />}
      {list.loaded && !list.items.length && <SubscriptionEmpty help="query.subscriptionMineEmptyHelp" />}
      {list.items.length > 0 && <ul>
        {list.items.map(item => {
          const endpoint = subscriptionEndpoint(subscriptionCollection(item.filterId),item);
          return <SubscriptionRow key={item.id} item={item} filter={{id:item.filterId,name:item.filterName}}
            canGroup={canGroup} busy={actions.busy} confirming={actions.confirm === item.id} cancel={actions.cancel}
            run={canWrite && item.filterName ? () => actions.runNow(endpoint,item) : undefined}
            resume={canWrite && item.filterName ? () => actions.resume(endpoint,item) : undefined}
            remove={canWrite ? () => actions.remove(endpoint,item) : undefined} />;
        })}
      </ul>}
      {list.hasMore && <More more={list.more} busy={list.busy} />}
    </div>
    <ReceivedGroupDigests canWrite={canWrite} /></>}
  </section>;
}

const receivedPath = '/query/subscriptions/received';

function ReceivedGroupDigests({canWrite}: {canWrite:boolean}) {
  const {t} = useText();
  const [version,setVersion] = useState(0);
  const list = usePages<ReceivedFilterSubscription>(receivedPath,version);
  const task = useTask();
  const heading = useRef<HTMLHeadingElement>(null);
  const headingId = useId();
  const reload = () => setVersion(current => current+1);
  function changeDelivery(item:ReceivedFilterSubscription) {
    void task.run(async () => {
      await command(receivedPath+'/'+encodeURIComponent(item.id)+'/opt-out',item.optedOut ? 'DELETE' : 'PUT');
      reload();
      heading.current?.focus({preventScroll:true});
    },item.optedOut ? 'query.subscriptionDeliveryRestored' : 'query.subscriptionUnsubscribed');
  }
  return <section className="query-subscription-list query-subscription-digests" aria-labelledby={headingId}>
    <h2 id={headingId} ref={heading} tabIndex={-1}>{t('query.subscriptionGroupDigests')}</h2>
    <Notice error={list.error ?? task.error} success={task.success} />
    {list.error && <button type="button" className="btn" onClick={reload}>{t('query.subscriptionReload')}</button>}
    {!list.loaded && !list.error && <Loading />}
    {list.loaded && !list.items.length && <p className="query-muted">{t('query.subscriptionNoGroupDigests')}</p>}
    {list.items.length > 0 && <>
      <p className="query-muted">{t('query.subscriptionGroupDigestsHelp')}</p>
      <ul>
        {list.items.map(item => <li className="query-subscription-row query-subscription-digest" key={item.id}>
          <div>
            <strong>{item.filterName}</strong><small>{item.groupName}</small>
            {item.optedOut && <small>{t('query.subscriptionDeliveryOff')}</small>}
          </div>
          {canWrite && <button type="button" className="btn" disabled={task.busy}
            onClick={() => changeDelivery(item)}>
            {t(item.optedOut ? 'query.subscriptionRestoreDelivery' : 'query.subscriptionUnsubscribe')}
          </button>}
        </li>)}
      </ul>
    </>}
    {list.hasMore && <More more={list.more} busy={list.busy} />}
  </section>;
}

export function FilterSubscriptions({path, refreshFilter}: {path:string; refreshFilter:()=>void}) {
  const {t} = useText();
  const {user} = useSession();
  const [open,setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  useEffect(() => {
    if (!open && returnFocus.current) {
      returnFocus.current = false;
      trigger.current?.focus();
    }
  },[open]);
  if (!user?.actions?.includes('query.subscriptions.write')) return null;
  const guest = 'guest' in user && user.guest === true;
  return <>
    <button ref={trigger} type="button" className="btn" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <Icon name="mail" />{t('query.subscriptionButton')}
    </button>
    {open && <SubscriptionDialog path={path+'/subscriptions'} canGroup={!guest && user.actions.includes('permission-directory.subscriptions.manage')}
      refreshFilter={refreshFilter} close={() => {returnFocus.current=true; setOpen(false);}} />}
  </>;
}
