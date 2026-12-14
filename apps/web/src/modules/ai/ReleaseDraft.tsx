import {useEffect,useRef,useState} from 'react';
import {useText} from '../../i18n';
import {Field} from '../../ui/components';
import {Icon} from '../../ui/icon';
import {useAiAvailability} from './availability';
import {AiJobStatus,AiOutputCopy,useAiJob} from './jobs';

export function AiReleaseDraft({projectId,versionId}:{projectId:string;versionId:string}) {
  const {t,locale}=useText();
  const {features}=useAiAvailability();
  const job=useAiJob();
  const generated=job.output?.feature==='releaseNotes'?job.output:null;
  const [edit,setEdit]=useState<{result:string;text:string}>();
  const text=generated && edit?.result===generated.text ? edit.text : generated?.text;
  const editor=useRef<HTMLTextAreaElement>(null);
  useEffect(()=>{if (generated) editor.current?.focus();},[generated]);
  if (!features.includes('releaseNotes')) return null;
  function download() {
    if (!text?.trim()) return;
    const url=URL.createObjectURL(new Blob([text],{type:'text/plain;charset=utf-8'}));
    const file=document.createElement('a');
    file.href=url;
    file.download='release-notes-draft.txt';
    file.click();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  return <div className="ai-draft-assistant">
    <div className="ai-actions">
      <button type="button" className="btn" disabled={job.busy} onClick={()=>{
        setEdit(undefined);
        job.run({feature:'releaseNotes',projectId,versionId,language:locale});
      }}><Icon name="bot"/>{t('ai.prepareRelease')}</button>
    </div>
    <AiJobStatus busy={job.busy} error={job.error}/>
    {generated && <div className="ai-output">
      <Field label={t('ai.releaseDraft')}>
        <textarea ref={editor} value={text??''} rows={7} maxLength={16000}
          className="release-notes-preview" onChange={event=>setEdit({result:generated.text,text:event.currentTarget.value})}/>
      </Field>
      <p className="muted">{t('ai.review')}</p>
      <div className="ai-actions">
        <button type="button" className="btn primary" disabled={!text?.trim()} onClick={download}>
          <Icon name="download"/>{t('ai.downloadDraft')}
        </button>
        {text && <AiOutputCopy text={text}/>}
      </div>
    </div>}
  </div>;
}
