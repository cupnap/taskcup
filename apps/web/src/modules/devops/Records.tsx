import type { DevopsItem, DevopsProjectItem } from '@taskcup/shared';
import {useState, type ReactElement} from 'react';
import { Link } from 'react-router-dom';
import { useText } from '../../i18n';
import { Badge, Loading, Notice } from '../../ui/components';
import { usePages } from '../../ui/hooks';
import { issuePage, issuePath } from '../issues/api';
import { More } from '../issues/common';
import { useProjectEvents } from '../../realtime';

export function useDevopsRevision(projectId: string, issueId?: string, includeGit = false) {
  const [version, setVersion] = useState(0);
  const refresh = () => setVersion(current => current+1);
  useProjectEvents(projectId,event => {
    if (event.type==='devops.changed' && (!issueId || event.payload.captures.some(row => row.issueIds.includes(issueId))))
      refresh();
    if (includeGit && event.type==='vcs.lifecycle.changed') refresh();
  },refresh);
  return {version,refresh};
}

function RecordBadge({item}: {item:DevopsItem}) {
  const {t,number} = useText();
  if (item.kind==='flag') return <>
    <Badge variant={item.enabled ? 'live' : 'neutral'} text={t(item.enabled ? 'devops.status.enabled' : 'devops.status.disabled')}/>
    {item.rollout!==undefined && <span>{t('devops.rollout',{value:number(item.rollout)})}</span>}
  </>;
  if (item.kind==='vulnerability') return <>
    <Badge variant={item.severity==='high' || item.severity==='critical' ? 'devops-alert' : 'neutral'}
      text={t(`devops.severity.${item.severity}`)}/>
    <Badge variant="neutral" text={t(`devops.status.${item.status}`)}/>
  </>;
  const variant = item.status==='successful' ? 'live' :
    item.status==='failed' || item.status==='rolled_back' ? 'devops-alert' : 'neutral';
  return <Badge variant={variant} text={t(`devops.status.${item.status}`)}/>;
}

export function RecordRow({item, actions}: {item:DevopsItem | DevopsProjectItem; actions?:ReactElement}) {
  const {t,date,number} = useText();
  const environmentLabel = (environment:Extract<DevopsItem,{kind:'deployment'}>['environment']) =>
    t('devops.environmentName',{name:environment.name,type:t(`devops.environment.${environment.type}`)});
  return <li className="devops-record">
    <div className="devops-record-main">
      <div className="devops-record-title">
        {item.url ? <a href={item.url} target="_blank" rel="noreferrer">{item.displayName}</a> : <strong>{item.displayName}</strong>}
        <div className="devops-badges"><RecordBadge item={item}/></div>
      </div>
      <div className="devops-record-meta">
        <span>{t(`devops.provider.${item.provider}`)}</span>
        <span>{item.pipelineId}</span>
        {item.kind==='deployment' && <span>{environmentLabel(item.environment)}</span>}
        <time dateTime={item.lastUpdated} aria-label={t('devops.updated')}>{date(item.lastUpdated)}</time>
      </div>
      {item.kind==='flag' && item.environments.length>0 && (
        <ul className="devops-flag-environments">
          {item.environments.map(({environment, enabled, rollout},index) => (
            <li key={environment.id+'-'+index}>
              <span>{environmentLabel(environment)}</span>
              <Badge variant={enabled ? 'live' : 'neutral'} text={t(enabled ? 'devops.status.enabled' : 'devops.status.disabled')}/>
              {rollout!==undefined && <span>{t('devops.rollout',{value:number(rollout)})}</span>}
            </li>
          ))}
        </ul>
      )}
      {'issueKeys' in item && item.issueKeys.length>0 && (
        <ul className="devops-issues" aria-label={t('devops.issueCount')}>
          {item.issueKeys.map(key => <li key={key}><Link to={issuePage(key)}>{key}</Link></li>)}
        </ul>
      )}
    </div>
    {actions && <div className="devops-row-actions">{actions}</div>}
  </li>;
}

const kinds = ['build','deployment','flag','vulnerability'] as const;

export function IssueRecords({projectId,issueId,issueKey,refreshVersion}: {
  projectId:string;issueId:string;issueKey:string;refreshVersion:number;
}) {
  const {t} = useText();
  const {version} = useDevopsRevision(projectId,issueId);
  const records = usePages<DevopsItem>(issuePath(issueKey)+'/devops',version+refreshVersion);
  if (records.error==='FORBIDDEN' || records.error==='NOT_FOUND') return null;
  return <>
    <Notice error={records.error}/>
    {!records.loaded && !records.error && <Loading/>}
    {kinds.map(kind => {
      const entries = records.items.filter(item => item.kind===kind);
      if (!entries.length) return null;
      return <section key={kind} className="devops-issue-group" aria-label={t(`devops.kind.${kind}`)}>
        <h4>{t(`devops.kind.${kind}`)}</h4>
        <ul className="devops-records">{entries.map(item => <RecordRow key={item.id} item={item}/>)}</ul>
      </section>;
    })}
    {records.hasMore && <More busy={records.busy} more={records.more}/>}
  </>;
}
