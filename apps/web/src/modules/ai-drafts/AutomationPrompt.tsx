import {useState} from 'react';
import type {AutomationInput} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field} from '../../ui/components';
import {Icon} from '../../ui/icon';
import {useAiAvailability} from '../ai/availability';
import {AiJobStatus,aiJobLanguage,useAiJob} from '../ai/jobs';
import './style.css';

export function AutomationPrompt({projectId,apply}:{projectId:string;apply:(id:string,rule:AutomationInput)=>void}) {
  const {t,locale}=useText();
  const availability=useAiAvailability();
  const [open,setOpen]=useState(false);
  const [prompt,setPrompt]=useState('');
  const ai=useAiJob();
  if (!availability.features.includes('automationDraft')) return null;
  const output=ai.output?.feature==='automationDraft'?ai.output:null;
  return <section className="ai-draft-card">
    <div className="ai-draft-header">
      <button className="btn" type="button" aria-expanded={open} onClick={()=>setOpen(previous=>!previous)}>
        <Icon name="bot"/>{t('ai-drafts.describeRule')}
      </button>
    </div>
    {open&&<>
      <Field label={t('ai-drafts.rulePrompt')}><textarea rows={3} maxLength={4000} value={prompt}
        onChange={event=>setPrompt(event.currentTarget.value)}/></Field>
      <div className="button-row">
        <button type="button" className="btn" disabled={ai.busy||!prompt.trim()}
          onClick={()=>ai.run({feature:'automationDraft',language:aiJobLanguage(locale),projectId,prompt})}>{t('ai-drafts.draftRule')}</button>
        {output&&ai.id&&<button type="button" className="btn primary" onClick={()=>apply(ai.id!,output.rule)}>
          {t('ai-drafts.reviewRule')}
        </button>}
      </div>
      <AiJobStatus busy={ai.busy} error={ai.error}/>
      {output&&<p role="status">{t('ai-drafts.ruleReady',{name:output.rule.name})}</p>}
    </>}
  </section>;
}
