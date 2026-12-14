import {useState, type ReactNode} from 'react';
import {Link} from 'react-router-dom';
import {createIssueSchema, type AiOutput} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Icon} from '../../ui/icon';
import {issuePage} from '../issues/api';
import {useAiAvailability} from './availability';
import {AiJobStatus, useAiJob} from './jobs';

export type SimilarIssue = Extract<AiOutput,{feature:'similar'}>['items'][number];

export function AiSimilarMatches({items, newTab, action}: {
  items:SimilarIssue[];
  newTab?:boolean;
  action?:(item:SimilarIssue)=>ReactNode;
}) {
  const {t,locale}=useText();
  const percent=new Intl.NumberFormat(locale,{style:'percent',maximumFractionDigits:0});
  return <ul className="ai-result-list" aria-label={t(newTab?'ai.possibleDuplicates':'ai.feature.similar')}>
    {items.map(item=><li key={item.id}>
      <div className="ai-result-item">
        <Link className="ai-result-title" to={issuePage(item.key)} target={newTab?'_blank':undefined}
          rel={newTab?'noopener noreferrer':undefined}><code>{item.key}</code>{item.title}</Link>
        <small className="muted">{t('ai.similarity',{score:percent.format(item.similarity)})}</small>
      </div>
      {action?.(item)}
    </li>)}
  </ul>;
}

export function AiDraftDuplicates({projectId,title}:{projectId:string;title:string}) {
  const {t,locale,number}=useText();
  const {features}=useAiAvailability();
  const [submitted,setSubmitted]=useState<string>();
  const job=useAiJob();
  const query=createIssueSchema.shape.title.safeParse(title);
  const current=query.success && submitted===query.data;
  const matches=current && job.output?.feature==='similar'?job.output.items:undefined;
  if (!features.includes('similar')) return null;
  return <div className="ai-dialog-panel">
    <div className="ai-actions">
      <button type="button" className="btn issue-small-button" disabled={!query.success} aria-disabled={job.busy || undefined}
        onClick={()=>{
          if (!query.success || job.busy) return;
          setSubmitted(query.data);
          job.run({feature:'similar',draft:{projectId,title:query.data},language:locale});
        }}>
        <Icon name="search"/>{t('ai.checkDuplicates')}
      </button>
    </div>
    <AiJobStatus busy={job.busy} error={current?job.error:undefined}/>
    {matches && (matches.length
      ? <div className="ai-output">
        <p className="muted" role="status">{t('ai.duplicateMatches',{count:number(matches.length)})}</p>
        <AiSimilarMatches items={matches} newTab/>
      </div>
      : <p className="muted" role="status">{t('ai.duplicatesEmpty')}</p>)}
  </div>;
}
