import {useRef,useState} from 'react';
import {aiDescriptionModeSchema,checkDocument,documentToText,plainTextDocument,type EditorRenderer} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field,Notice} from '../../ui/components';
import {sameValue,type DraftValue} from '../../ui/editor';
import {Icon} from '../../ui/icon';
import {useAiAvailability} from './availability';
import {AiJobStatus,AiOutputCopy,useAiJob} from './jobs';

const maxDraftLength=12000;

export function AiDescriptionAssistant({issueKey,renderer,value,replace}:{issueKey:string;renderer:EditorRenderer;
  value:DraftValue;replace:(value:DraftValue)=>void}) {
  const {t}=useText();
  const {features}=useAiAvailability();
  const [open,setOpen]=useState(false);
  const trigger=useRef<HTMLButtonElement>(null);
  if (!features.includes('description')) return null;
  function close(restore:boolean) {
    setOpen(false);
    if (restore) requestAnimationFrame(()=>trigger.current?.focus());
  }
  return <>
    <div className="ai-actions">
      <button ref={trigger} type="button" className="btn" aria-expanded={open}
        onClick={()=>open?close(true):setOpen(true)}><Icon name="bot"/>{t('ai.descriptionAssistant')}</button>
    </div>
    {open && <DraftAssistant issueKey={issueKey} renderer={renderer} value={value} replace={replace} close={close}/>}
  </>;
}

function DraftAssistant({issueKey,renderer,value,replace,close}:{issueKey:string;renderer:EditorRenderer;
  value:DraftValue;replace:(value:DraftValue)=>void;close:(restore:boolean)=>void}) {
  const {t,locale,number}=useText();
  const original=(value.doc?documentToText(value.doc):value.text).trim();
  const [mode,setMode]=useState<ReturnType<typeof aiDescriptionModeSchema.parse>>(original?'rewrite':'draft');
  const [submitted,setSubmitted]=useState<DraftValue>();
  const job=useAiJob();
  const stale=submitted && !sameValue(submitted,value);
  const text=job.output?.feature==='description'?job.output.text:null;
  const visual=text && renderer==='rich' ? checkDocument(plainTextDocument(text)) : null;
  const canApply=!stale && (!visual || visual.ok);
  function generate() {
    const draft=original.slice(0,maxDraftLength).replace(/[\uD800-\uDBFF]$/u,'');
    setSubmitted(value);
    job.run({feature:'description',issueKey,language:locale,mode,...(draft && {draft})});
  }
  return <div className="ai-draft-assistant" onKeyDown={event=>{
    if (event.key==='Escape') {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    }
  }}>
    <Field label={t('ai.descriptionMode')}>
      <select autoFocus value={mode} onChange={event=>setMode(aiDescriptionModeSchema.parse(event.currentTarget.value))}>
        {aiDescriptionModeSchema.options.map(option=><option key={option} value={option}>{t(`ai.mode.${option}`)}</option>)}
      </select>
    </Field>
    {original.length>maxDraftLength && <p className="muted">{t('ai.draftLimit',{count:number(maxDraftLength)})}</p>}
    <div className="ai-actions">
      <button className="btn primary" type="button" disabled={job.busy || mode!=='draft'&&!original}
        onClick={generate}>{t('ai.prepareDescription')}</button>
      <button className="btn" type="button" onClick={()=>close(true)}>{t('ai.closeAssistant')}</button>
    </div>
    <AiJobStatus busy={job.busy} error={job.error}/>
    {text && <div className="ai-output">
      <p className="ai-result" role="status">{text}</p>
      <p className="muted">{t(stale?'ai.newerDraft':'ai.review')}</p>
      {visual && !visual.ok && <Notice error="AI_INVALID_RESULT"/>}
      <div className="ai-actions">
        <button className="btn primary" type="button" disabled={!canApply}
          onClick={()=>{replace(visual?.ok?{doc:visual.document}:{text});close(false);}}>{t('ai.applyDraft')}</button>
        <AiOutputCopy text={text}/>
      </div>
    </div>}
  </div>;
}
