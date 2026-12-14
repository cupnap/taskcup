import { useId, useState, type ReactNode } from 'react';
import type { Issue, VcsDevelopment, VcsDevelopmentItem, VcsDevelopmentKind } from '@taskcup/shared';
import { page } from '../../client';
import { useText } from '../../i18n';
import { Badge, Loading, Notice } from '../../ui/components';
import { useResource, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { issuePath } from '../issues/api';
import { Copy } from './Clipboard';
import { IssueRecords } from '../devops/Records';

const listLabels = {branch:'vcs.branches',commit:'vcs.commits',request:'vcs.requests'} as const;

function DevRow({item}: {item:VcsDevelopmentItem}) {
  const {t,date} = useText();
  const title = item.kind==='branch' ? item.name : item.kind==='commit' ? item.message : item.title;
  const label = title || (item.kind==='commit' ? item.sha.slice(0,10) : item.repository.name);
  const when = item.kind==='branch' ? null : item.kind==='commit' ? item.createdAt : item.updatedAt;
  const author = item.kind==='branch' ? null : item.author;
  return <li className="vcs-dev-item">
    <div className="vcs-dev-item-title">
      {item.url ? <a href={item.url} target="_blank" rel="noreferrer">{label}</a> : <span>{label}</span>}
      {item.kind==='request' && <Badge
        variant={item.status==='open' || item.status==='merged' ? 'live' : 'neutral'}
        text={t(`vcs.request.${item.status}`)}
      />}
    </div>
    <small className="vcs-metadata">
      <span>{item.repository.name}</span>
      {item.kind==='commit' && <code dir="ltr">{item.sha.slice(0,8)}</code>}
      {author && <span>{author}</span>}
      {when && <time dateTime={when}>{date(when)}</time>}
    </small>
    {item.kind==='request' && item.reviewers.length>0 &&
      <small className="vcs-metadata">{t('vcs.reviewers',{names:item.reviewers.join(', ')})}</small>}
  </li>;
}

function DevList({kind,path,initial,cursor,total}: {
  kind:VcsDevelopmentKind;path:string;initial:VcsDevelopmentItem[];cursor:string|null;total:number;
}) {
  const {t,number} = useText();
  const task = useTask();
  const [loaded,setLoaded] = useState<{items:VcsDevelopmentItem[];nextCursor:string|null}>();
  const next = loaded ? loaded.nextCursor : cursor;
  return <details className="vcs-dev-group" open={total>0 && total<=5}>
    <summary><span>{t(listLabels[kind])}</span><span className="vcs-count">{number(total)}</span><Icon name="chevron"/></summary>
    <ul aria-label={t(listLabels[kind])}>
      {[...initial,...(loaded?.items ?? [])].map(item=><DevRow key={item.id} item={item}/>)}
    </ul>
    <Notice error={task.error}/>
    {next && <button className="text-btn" type="button" disabled={task.busy} onClick={()=>void task.run(async()=>{
      const result = await page<VcsDevelopmentItem>(path+'/'+kind,next);
      setLoaded(previous=>({items:[...(previous?.items ?? []),...result.items],nextCursor:result.nextCursor}));
    })}>{t('workspace.more')}</button>}
  </details>;
}

function BranchAction({choices}: {choices:VcsDevelopment['createBranches']}) {
  const {t} = useText();
  const [selected,select] = useState(choices[0]?.repository.id ?? '');
  const choice = choices.find(({repository})=>repository.id===selected) ?? choices[0];
  const labelId = useId();
  if (!choice) return null;
  return <details className="vcs-create-branch">
    <summary className="text-btn"><Icon name="plus"/>{t('vcs.createBranch')}</summary>
    {choices.length>1 && <div className="field">
      <label htmlFor={labelId}>{t('vcs.repos')}</label>
      <select id={labelId} value={choice.repository.id} onChange={event=>select(event.target.value)}>
        {choices.map(({repository})=><option key={repository.id} value={repository.id}>
          {t('vcs.repositoryChoice',{name:repository.name,provider:t(`vcs.provider.${repository.provider}`)})}
        </option>)}
      </select>
    </div>}
    <code dir="ltr" className="vcs-branch-name">{choice.name}</code>
    <div className="button-row">
      <a className="btn vcs-compact-button" href={choice.url} target="_blank" rel="noreferrer">
        {t('vcs.createBranch')}<Icon name="arrow"/>
      </a>
      <Copy value={choice.name} labelKey="vcs.copyBranch"/>
    </div>
  </details>;
}

function DevPanel({issue}: {issue:Issue}) {
  const {t} = useText();
  const heading = useId();
  const path = issuePath(issue.key) + '/development';
  const {data,error,refresh} = useResource<VcsDevelopment>(path);
  const [version,setVersion] = useState(0);
  if (error==='FORBIDDEN' || error==='NOT_FOUND') return null;
  let content:ReactNode;
  if (error) content = <Notice error={error}/>;
  else if (!data) content = <Loading/>;
  else content = <>
    {data.branchTotal+data.commits.total+data.pullRequests.total===0 && <p className="vcs-empty">{t('vcs.emptyDevelopment')}</p>}
    <div className="vcs-dev-groups" key={version}>
      <DevList kind="branch" path={path} initial={data.branches} total={data.branchTotal} cursor={data.branchCursor}/>
      <DevList kind="commit" path={path} initial={data.commits.items} total={data.commits.total} cursor={data.commits.nextCursor}/>
      <DevList kind="request" path={path} initial={data.pullRequests.items} total={data.pullRequests.total} cursor={data.pullRequests.nextCursor}/>
    </div>
    <BranchAction choices={data.createBranches}/>
  </>;
  return <section className="issue-section vcs-dev" aria-labelledby={heading}>
    <div className="vcs-dev-heading">
      <h3 id={heading}>{t('vcs.development')}</h3>
      <button className="text-btn" type="button" onClick={()=>{refresh();setVersion(value=>value+1);}}>{t('vcs.refresh')}</button>
    </div>
    {content}
    <IssueRecords projectId={issue.projectId} issueId={issue.id} issueKey={issue.key} refreshVersion={version}/>
  </section>;
}

export function Development({issue}: {issue:Issue}) {
  return issue.actions.includes('vcs.view') ? <DevPanel key={issue.key} issue={issue}/> : null;
}
