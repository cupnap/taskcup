import {useId,useState} from 'react';
import type {AiOutput} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field} from '../../ui/components';
import {Icon} from '../../ui/icon';
import {useAiAvailability} from '../ai/availability';
import {AiJobStatus,aiJobLanguage,useAiJob} from '../ai/jobs';
import './style.css';

type Chart=NonNullable<Extract<AiOutput,{feature:'projectInsights'}>['chart']>;

function InsightsChart({chart}:{chart:Chart}) {
  const {t,number}=useText();
  const maximum=Math.max(1,...chart.points.map(point=>point.count));
  return <figure className="ai-insights-chart">
    <figcaption>{chart.title}</figcaption>
    {chart.points.length===0?<p className="muted">{t('ai-drafts.noChartData')}</p>:<ul>
      {chart.points.map(({label,count},index)=><li key={label+'/'+index}>
        <span>{label}</span>
        <meter min={0} max={maximum} value={count} aria-hidden="true"/>
        <strong>{number(count)}</strong>
      </li>)}
    </ul>}
  </figure>;
}

export function ProjectInsights({projectId}:{projectId:string}) {
  const {t,locale,date}=useText();
  const {features}=useAiAvailability();
  const [prompt,setPrompt]=useState('');
  const job=useAiJob();
  const heading=useId();
  if (!features.includes('projectInsights')) return null;
  const output=job.output?.feature==='projectInsights'?job.output:null;
  return <section className="panel ai-draft-card ai-insights" aria-labelledby={heading}>
    <header className="ai-draft-header">
      <Icon name="bot"/>
      <h2 id={heading}>{t('ai-drafts.projectInsights')}</h2>
    </header>
    <form onSubmit={event=>{
      event.preventDefault();
      job.run({feature:'projectInsights',projectId,language:aiJobLanguage(locale),prompt:prompt.trim()||undefined});
    }}>
      <Field label={t('ai-drafts.insightsPrompt')}>
        <input value={prompt} maxLength={2000} placeholder={t('ai-drafts.insightsExample')}
          onChange={event=>setPrompt(event.currentTarget.value)}/>
      </Field>
      <button className="btn" disabled={job.busy}>{t('ai-drafts.generateInsights')}</button>
    </form>
    <AiJobStatus busy={job.busy} error={job.error}/>
    <div className="ai-insights-result" aria-live="polite">
      {output&&<>
        {output.generatedAt&&<p className="muted">
          <time dateTime={output.generatedAt}>{t('ai-drafts.snapshotAt',{date:date(output.generatedAt)})}</time>
        </p>}
        <p>{output.text}</p>
        {output.chart&&<InsightsChart chart={output.chart}/>}
      </>}
    </div>
  </section>;
}
