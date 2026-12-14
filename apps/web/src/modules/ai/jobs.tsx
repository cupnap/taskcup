import {useState} from 'react';
import {aiJobInputSchema,type AiJob,type AiJobInput} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {Notice} from '../../ui/components';
import {copyText} from '../../ui/editor/clipboard';
import {useResource,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';

const poll={interval:600,firstDelay:200,until:(job:AiJob|undefined)=>
  !job || job.status==='succeeded' || job.status==='failed'};

export {aiJobLanguage} from '@taskcup/shared';

export function useAiJob() {
  const start=useTask();
  const [id,setId]=useState<string>();
  const result=useResource<AiJob>(id?'/ai/jobs/'+encodeURIComponent(id):null,poll);
  const error=start.error??result.error??result.data?.error??undefined;
  const output=result.data?.status==='succeeded'?result.data.output:null;
  const busy=start.busy || (!!id && !error && !output && result.data?.status!=='failed');
  function run(input:AiJobInput) {
    if (busy) return;
    setId(undefined);
    void start.run(async()=>{
      const job=await send<AiJob>('/ai/jobs','POST',aiJobInputSchema,input);
      setId(job.id);
    });
  }
  return {busy,error,output,run,id};
}

export function AiJobStatus({busy,error}:{busy:boolean;error?:string}) {
  const {t}=useText();
  return <>{busy && <p role="status" className="loading">{t('ai.thinking')}</p>}<Notice error={error}/></>;
}

export function AiOutputCopy({text}:{text:string}) {
  const {t}=useText();
  const task=useTask();
  return <>
    <button className="btn" type="button" disabled={task.busy}
      onClick={()=>void task.run(()=>copyText(text),'ai.copied')}>
      <Icon name="copy"/>{t('ai.copy')}
    </button>
    <Notice error={task.error} success={task.success}/>
  </>;
}
