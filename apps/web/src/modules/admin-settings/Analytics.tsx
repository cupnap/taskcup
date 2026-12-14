import {useEffect, useId, useRef, useState} from 'react';
import {siteFieldDependencySchema, type SiteConfigurationItem, type SiteFieldDependency, type SiteUsage} from '@taskcup/shared';
import {Link} from 'react-router-dom';
import {command, RequestError} from '../../client';
import {useText} from '../../i18n';
import {EmptyState, Input, Loading, Notice} from '../../ui/components';
import {usePages, useResource, useTask} from '../../ui/hooks';
import './optimizer.css';

const usagePath = '/admin/settings/usage';
const configurationPath = '/admin/settings/configuration';
const metrics = ['activeUsers', 'activeUsers30d', 'projects', 'archivedProjects', 'issues', 'boards', 'dashboards'] as const;

export function UsageStatistics() {
  const {t, number} = useText();
  const {data, error, refresh} = useResource<SiteUsage>(usagePath);
  return <section className="panel site-settings-panel">
    <h2>{t('admin-settings.usage')}</h2>
    {error ? <>
      <Notice error={error} />
      <button className="btn" type="button" onClick={refresh}>{t('workspace.retry')}</button>
    </> : data ? <dl className="site-metrics">
      {metrics.map(metric => <div key={metric}><dt>{t(`admin-settings.${metric}`)}</dt><dd>{number(data[metric])}</dd></div>)}
    </dl> : <Loading />}
  </section>;
}

export function ConfigurationAnalysis({canManage}: {canManage: boolean}) {
  const {t, number, date} = useText();
  const [filter, setFilter] = useState('');
  const [query, setQuery] = useState('');
  const [revision, advance] = useState(0);
  const [cleanupOnly, setCleanupOnly] = useState(false);
  const [action, setAction] = useState<{item:SiteConfigurationItem;kind:'delete'|'narrow'|'dependencies'}>();
  const [changed, setChanged] = useState<'delete'|'narrow'>();
  const search = useRef<HTMLFormElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const filters = new URLSearchParams();
  if (query) filters.set('q', query);
  if (cleanupOnly) filters.set('cleanup', 'true');
  const list = usePages<SiteConfigurationItem>(configurationPath + (filters.size ? '?' + filters : ''), revision);
  function close(change?: 'delete'|'narrow') {
    setAction(undefined);
    if (change) {
      setChanged(change);
      advance(value => value + 1);
    }
    requestAnimationFrame(() => (change ? search.current?.querySelector('input') : trigger.current)?.focus());
  }
  function open(button:HTMLButtonElement,item:SiteConfigurationItem,kind:NonNullable<typeof action>['kind']) {
    trigger.current = button;
    setChanged(undefined);
    setAction({item,kind});
  }
  return <section className="panel site-settings-panel">
    <h2>{t('admin-settings.configuration')}</h2>
    <p className="muted site-settings-hint">{t('admin-settings.configurationHelp')}</p>
    <form className="site-settings-search" ref={search} onSubmit={event => {
      event.preventDefault();
      setChanged(undefined);
      setQuery(filter.trim());
    }}>
      <Input label={t('admin-settings.searchConfiguration')} type="search" maxLength={254}
        value={filter} onChange={event => setFilter(event.target.value)}/>
      <button type="submit" className="btn">{t('admin-settings.search')}</button>
    </form>
    <label className="site-settings-check">
      <input type="checkbox" checked={cleanupOnly} onChange={event => {
        setChanged(undefined);
        setCleanupOnly(event.target.checked);
      }}/>
      <span>{t('admin-settings.cleanupOnly')}</span>
    </label>
    <Notice error={list.error} success={list.error || !changed ? undefined :
      changed === 'delete' ? 'admin-settings.fieldDeleted' : 'admin-settings.fieldNarrowed'}/>
    {list.error && <button type="button" className="btn" onClick={() => advance(value => value + 1)}>{t('workspace.retry')}</button>}
    {!list.loaded && !list.error && <Loading />}
    {list.loaded && !list.items.length && <EmptyState icon="settings" title={t('admin-settings.noMatches')}
      hint={t(query ? 'admin-settings.tryOtherSearch' : cleanupOnly ? 'admin-settings.noCleanup' : 'admin-settings.noConfiguration')}/>}
    {!!list.items.length && <table role="table" className="site-configuration-list">
      <thead><tr>
        <th scope="col">{t('admin-settings.configName')}</th>
        <th scope="col">{t('admin-settings.configKind')}</th>
        <th scope="col">{t('admin-settings.configStatus')}</th>
        {canManage && <th scope="col">{t('admin-settings.configActions')}</th>}
      </tr></thead>
      <tbody role="rowgroup">{list.items.map(item => <tr role="row" key={item.kind + ':' + item.id}>
        <td role="cell"><strong>{item.name}</strong></td>
        <td role="cell">{t(`admin-settings.${item.kind}`)}</td>
        <td role="cell"><span className="site-config-state" data-used={item.used || !!item.dependencies?.length || undefined}>
          {t(item.used || item.dependencies?.length ? 'admin-settings.used' : item.cleanupEligible ? 'admin-settings.eligible' : 'admin-settings.unused')}
        </span>
          {item.issueCount !== undefined && <small className="site-config-note">
            {t('admin-settings.fieldIssueCount', {count: number(item.issueCount)})}
          </small>}
          {item.lastValueUpdate && <small className="site-config-note">
            {t('admin-settings.fieldLastChanged', {date: date(item.lastValueUpdate)})}
          </small>}
          {!!item.dependencies?.length && <button className="btn site-config-note" type="button"
            onClick={event => open(event.currentTarget,item,'dependencies')}>
            {t('admin-settings.optimizerDependencies',{count:number(item.dependencies.length)})}
          </button>}
        </td>
        {canManage && <td role="cell">
          {item.cleanupEligible && <button type="button" className="btn" onClick={event => open(event.currentTarget,item,'delete')}>
            {t('admin-settings.deleteField')}
          </button>}
          {item.narrowable && <button type="button" className="btn" onClick={event => open(event.currentTarget,item,'narrow')}>
            {t('admin-settings.narrowContext')}
          </button>}
        </td>}
      </tr>)}</tbody>
    </table>}
    {list.hasMore && <button type="button" className="btn" disabled={list.busy} onClick={list.more}>{t('workspace.more')}</button>}
    {action && <FieldOptimization {...action} close={close}/>}
  </section>;
}

function DependencyList({dependencies}: {dependencies:SiteFieldDependency[]}) {
  const {t,lookup} = useText();
  return <ul className="site-field-dependencies">{dependencies.map(dependency => {
    const {kind,id,containerId,containerName,name} = dependency;
    const label = kind==='dashboard-widget'
      ? (lookup('admin-settings.optimizer-widget-'+name) ?? t('admin-settings.dependency-dashboard-widget'))
      : name;
    const link = kind==='saved-filter' ? '/search/filters/'+id : kind==='dashboard-widget' ? '/dashboards/'+containerId : null;
    const text = containerName ? t('admin-settings.optimizerDependencyName',{container:containerName,label}) : label;
    return <li key={kind+':'+containerId+':'+id}>
      <small className="muted">{t(`admin-settings.dependency-${kind}`)}</small>
      {link ? <Link to={link}>{text}</Link> : <span>{text}</span>}
    </li>;
  })}</ul>;
}

function FieldOptimization({item,kind,close}: {
  item:SiteConfigurationItem;kind:'delete'|'narrow'|'dependencies';close:(changed?:'delete'|'narrow') => void;
}) {
  const {t} = useText();
  const task = useTask();
  const [addedUses,setAddedUses] = useState<SiteFieldDependency[]>();
  const title = useId();
  const hint = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {dialog.current?.showModal();},[]);
  const cancel = () => {if (!task.busy) close();};
  const dependencies = addedUses ?? (kind==='dependencies' ? item.dependencies : undefined);
  return <dialog ref={dialog} className="site-onboarding" aria-labelledby={title} aria-describedby={hint}
    onCancel={event => {event.preventDefault(); cancel();}}>
    <h2 id={title}>{t(kind==='delete' ? 'admin-settings.confirmDelete' : kind==='narrow'
      ? 'admin-settings.confirmNarrowContext' : 'admin-settings.optimizerDependencyTitle',{name:item.name})}</h2>
    <p id={hint}>{t(kind==='delete' ? 'admin-settings.confirmHint' : kind==='narrow'
      ? 'admin-settings.narrowContextHelp' : 'admin-settings.optimizerDependencyHelp')}</p>
    <Notice {...task}/>
    {dependencies && <DependencyList dependencies={dependencies}/>}
    <div className="site-settings-actions">
      <button type="button" className="btn" autoFocus disabled={task.busy} onClick={cancel}>
        {t(kind==='dependencies' ? 'workspace.close' : 'workspace.cancel')}
      </button>
      {kind!=='dependencies' && <button type="button" className={'btn ' + (kind==='delete' ? 'danger' : 'primary')}
        disabled={task.busy} onClick={() => void task.run(async () => {
          setAddedUses(undefined);
          try {
            const url = configurationPath+'/fields/'+item.id;
            if (kind==='delete') await command(url,'DELETE');
            else await command(url+'/narrow','POST',{});
            close(kind);
          } catch (error) {
            if (error instanceof RequestError && error.code==='CUSTOMFIELD_IN_USE' &&
                typeof error.details==='object' && error.details && 'dependencies' in error.details &&
                Array.isArray(error.details.dependencies)) {
              const parsed = siteFieldDependencySchema.array().safeParse(error.details.dependencies);
              if (parsed.success) setAddedUses(parsed.data);
            }
            throw error;
          }
        })}>{t(kind==='delete' ? 'admin-settings.deleteField' : 'admin-settings.narrowContext')}</button>}
    </div>
  </dialog>;
}
