import {useRef,useState} from 'react';
import type {DashboardWidget,Project} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field,Loading,Notice} from '../../ui/components';
import {usePages} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {useAiAvailability} from '../ai/availability';
import {AiJobStatus,aiJobLanguage,useAiJob} from '../ai/jobs';
import {More} from '../issues/common';
import './style.css';

export function DashboardChartPrompt({dashboardId,apply}:{dashboardId:string;apply:(widget:DashboardWidget)=>void}) {
  const {t,locale}=useText();
  const {features}=useAiAvailability();
  const [open,setOpen]=useState(false);
  const [projectId,setProject]=useState('');
  const [prompt,setPrompt]=useState('');
  const [submitted,setSubmitted]=useState<{projectId:string;prompt:string}>();
  const trigger=useRef<HTMLButtonElement>(null);
  const projects=usePages<Project>(open?'/projects':null);
  const ai=useAiJob();
  if (!features.includes('projectInsights')) return null;
  const available=projects.items.filter(project=>project.actions.includes('issue.view'));
  const current=submitted?.projectId===projectId && submitted.prompt===prompt;
  const generated=current&&ai.output?.feature==='projectInsights'?ai.output.widget:undefined;
  return <section className="ai-draft-card">
    <div className="ai-draft-header">
      <button type="button" className="btn" ref={trigger} aria-expanded={open}
        onClick={()=>setOpen(previous=>!previous)}>
        <Icon name="bot"/>{t('ai-drafts.dashboardPrompt')}
      </button>
    </div>
    {open&&<>
      <Field label={t('ai-drafts.dashboardProject')}>
        <select value={projectId} disabled={ai.busy} onChange={event=>setProject(event.currentTarget.value)}>
          <option value="">{t('query.select')}</option>
          {available.map(project=><option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
      </Field>
      {!projects.loaded&&!projects.error&&<Loading/>}
      {projects.hasMore&&<More busy={projects.busy} more={projects.more}/>}
      {projects.loaded&&!available.length&&!projects.hasMore&&<p className="muted">{t('ai-drafts.dashboardNoProjects')}</p>}
      <Notice error={projects.error}/>
      <Field label={t('ai-drafts.dashboardRequest')}>
        <textarea rows={2} maxLength={2000} value={prompt} disabled={ai.busy}
          onChange={event=>setPrompt(event.currentTarget.value)}/>
      </Field>
      <div className="button-row">
        <button type="button" className="btn" disabled={ai.busy||!projectId||!prompt.trim()} onClick={()=>{
          setSubmitted({projectId,prompt});
          ai.run({feature:'projectInsights',dashboardId,projectId,prompt,language:aiJobLanguage(locale)});
        }}>{t('ai-drafts.draftChart')}</button>
        {generated&&<button type="button" className="btn primary" onClick={()=>{
          apply(generated);
          setOpen(false);
          trigger.current?.focus();
        }}>{t('ai-drafts.reviewChart')}</button>}
      </div>
      <AiJobStatus busy={ai.busy} error={ai.error}/>
    </>}
  </section>;
}
