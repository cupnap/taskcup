import {useRef,useState} from 'react';
import {useText} from '../../i18n';
import {Field} from '../../ui/components';
import {Icon} from '../../ui/icon';
import {IssueDialog} from '../issues/common';
import {useAiAvailability} from './availability';
import {AiJobStatus,AiOutputCopy,useAiJob} from './jobs';

export function AiTqlAssistant({apply}:{apply:(query:string)=>void}) {
  const {t}=useText();
  const {features}=useAiAvailability();
  const [open,setOpen]=useState(false);
  const trigger=useRef<HTMLButtonElement>(null);
  if (!features.includes('tql')) return null;
  function close() {
    setOpen(false);
    requestAnimationFrame(()=>trigger.current?.focus());
  }
  return <>
    <button className="btn" ref={trigger} type="button" aria-haspopup="dialog" onClick={()=>setOpen(true)}>
      <Icon name="bot"/>{t('ai.feature.tql')}
    </button>
    {open && <IssueDialog title={t('ai.feature.tql')} close={close}>
      <QueryPrompt apply={query=>{setOpen(false);apply(query);}}/>
    </IssueDialog>}
  </>;
}

function QueryPrompt({apply}:{apply:(query:string)=>void}) {
  const {t,locale}=useText();
  const [prompt,setPrompt]=useState('');
  const job=useAiJob();
  const query=job.output?.feature==='tql'?job.output.query:null;
  return <div className="ai-dialog-panel">
    <form className="ai-dialog-panel" onSubmit={event=>{
      event.preventDefault();
      job.run({feature:'tql',language:locale,prompt});
    }}>
      <Field label={t('ai.tqlPrompt')}>
        <textarea data-initial-focus value={prompt} maxLength={3000} rows={4} required
          placeholder={t('ai.tqlExample')} onChange={event=>setPrompt(event.currentTarget.value)}/>
      </Field>
      <div className="ai-actions">
        <button className="btn primary" type="submit" disabled={job.busy || !prompt.trim()}>{t('ai.prepareTql')}</button>
      </div>
    </form>
    <AiJobStatus busy={job.busy} error={job.error}/>
    {query && <div className="ai-output">
      <pre dir="ltr" className="ai-result ai-result-query" role="status">{query}</pre>
      <p className="muted">{t('ai.review')}</p>
      <div className="ai-actions">
        <button className="btn primary" type="button" onClick={()=>apply(query)}>{t('ai.applyDraft')}</button>
        <AiOutputCopy text={query}/>
      </div>
    </div>}
  </div>;
}
