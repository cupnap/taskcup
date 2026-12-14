import type {Issue} from '@taskcup/shared';
import {useEffect, useId, useRef, useState} from 'react';
import {useLocation} from 'react-router-dom';
import {useModules, PluginFrame} from '../plugin-host/PluginSlots';
import {useText} from '../../i18n';
import {issuePath} from '../issues/api';
import {LinkCollection} from './LinkCollection';

const tabs = [{id: 'related', label: 'links.related'}, {id: 'designs', label: 'links.designs'}] as const;
type LinkTab = typeof tabs[number]['id'];

export function IssueExternalLinks({issue, refresh}: {issue: Issue; refresh: () => void}) {
  const {t} = useText();
  const [tab, setTab] = useState<LinkTab>('related');
  const context = {slot:'issue.designs', projectId:issue.projectId, issueId:issue.id, issueKey:issue.key} as const;
  const modules = useModules(context, !issue.archivedAt);
  const relatedContext = {...context,slot:'issue.related'} as const;
  const relatedModules = useModules(relatedContext, !issue.archivedAt);
  const search = useLocation().search;
  const launch = modules.some(({pluginKey}) => new URLSearchParams(search).has('plugin-' + pluginKey));
  useEffect(() => {if (launch) setTab('designs');}, [launch]);
  const base = useId();
  const tabsRef = useRef<HTMLDivElement>(null);
  const canManage = !issue.archived && issue.actions.includes('links.issue.manage') && issue.actions.includes('link.manage');
  return <section className="issue-section links-issue-section" aria-label={t('links.external')}>
    <header className="issue-section-head"><h3>{t('links.external')}</h3></header>
    <div ref={tabsRef} className="links-tabs" role="tablist" aria-label={t('links.external')}>
      {tabs.map(({id, label}) => <button type="button" role="tab" key={id} id={base + '-' + id} aria-controls={base + '-panel'}
        aria-selected={id === tab} tabIndex={id === tab ? 0 : -1} onClick={() => setTab(id)} onKeyDown={event => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          const next = event.key === 'Home' ? 'related' : event.key === 'End' ? 'designs' : id === 'related' ? 'designs' : 'related';
          setTab(next);
          tabsRef.current?.querySelector<HTMLElement>(next === 'related' ? '[role=tab]:first-child' : '[role=tab]:last-child')?.focus();
        }}>{t(label)}</button>)}
    </div>
    <div id={base + '-panel'} aria-labelledby={base + '-' + tab} role="tabpanel" className="links-tabpanel" tabIndex={0}>
      <LinkCollection key={issue.id + tab} mode={tab} projectId={issue.projectId} issueId={issue.id} canManage={canManage} issue={tab === 'related' && !issue.archived && issue.actions.includes('link.manage') &&
          issue.actions.includes('issue-extras.remote-links.edit') ? issue : undefined}
        path={issuePath(issue.key) + '/external-links'} refreshIssue={refresh} />
      {(tab === 'designs' ? modules : relatedModules).map(item => <PluginFrame key={item.installationId + '/' + item.key}
        item={item} context={tab === 'designs' ? context : relatedContext}/>)}
    </div>
  </section>;
}
