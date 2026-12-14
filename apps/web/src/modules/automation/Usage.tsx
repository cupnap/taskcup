import {useId,useRef,useState} from 'react';
import {
  automationLimitsSchema,automationMonthlyLimitMax,automationProjectLimitsSchema,automationRetentionSettingsSchema,
  type automationProjectUsageSchema,type automationUsageSchema,
} from '@taskcup/shared';
import {get,send} from '../../client';
import {useText} from '../../i18n';
import {Field,Input,Loading,Notice} from '../../ui/components';
import {formatCalendarDay} from '../../ui/DateTimeInput';
import {codeOf,useResource,useTask} from '../../ui/hooks';
import {Toggle,useWords} from './controls';

type UsageData=ReturnType<typeof automationUsageSchema.parse>|ReturnType<typeof automationProjectUsageSchema.parse>;
type UsageProps={base:string;editable:boolean;siteSettings?:boolean};

export function Usage({base,editable,siteSettings}:UsageProps) {
  const {t}=useText();
  const usage=useResource<UsageData>(base+'/usage');
  if(usage.error) return <div>
    <Notice error={usage.error}/>
    <button type="button" className="btn" onClick={usage.refresh}>{t('workspace.retry')}</button>
  </div>;
  return usage.data?<>
    <UsageForm initial={usage.data} base={base} editable={editable}/>
    {siteSettings&&editable&&<JournalRetention path={base+'/retention'}/>}
  </>:<Loading/>;
}

type Retention = ReturnType<typeof automationRetentionSettingsSchema.parse>;

function JournalRetention({path}:{path:string}) {
  const w = useWords();
  const {t} = useText();
  const heading = useId();
  const settings = useResource<Retention>(path);
  return <section className="automation-usage" aria-labelledby={heading}>
    <h3 id={heading}>{w('retentionTitle')}</h3>
    {settings.error?<div>
      <Notice error={settings.error}/>
      <button type="button" className="btn" onClick={settings.refresh}>{t('workspace.retry')}</button>
    </div>:settings.data?<RetentionForm path={path} initial={settings.data}/>:<Loading/>}
  </section>;
}

function RetentionForm({path,initial}:{path:string;initial:Retention}) {
  const {t} = useText();
  const w = useWords();
  const task = useTask();
  const input = useRef<HTMLInputElement>(null);
  const [policy,setPolicy] = useState(initial);
  const [days,setDays] = useState(String(initial.days));
  const [stale,setStale] = useState(false);
  const draft = automationRetentionSettingsSchema.safeParse({version:policy.version,days:Number(days)});
  const blocked = task.busy || stale || !draft.success || draft.data.days===policy.days;

  function adopt(settings:Retention) {
    setPolicy(settings);
    setDays(String(settings.days));
    setStale(false);
  }

  return <form className="automation-block automation-limit-form" aria-busy={task.busy} onSubmit={event=>{
    event.preventDefault();
    if (blocked || !draft.success) return;
    void task.run(async()=>{
      try {
        adopt(await send<Retention>(path,'PUT',automationRetentionSettingsSchema,draft.data));
      } catch (error) {
        if (codeOf(error)==='AUTOMATION_RETENTION_STALE') setStale(true);
        throw error;
      }
    },'workspace.saved');
  }}>
    <Field label={w('retentionDays')} hint="automation.retentionHint">
      <input ref={input} value={days} onChange={event=>setDays(event.currentTarget.value)}
        type="number" min={1} max={3650} step={1} required readOnly={task.busy}/>
    </Field>
    <Notice {...task}/>
    <div className="button-row">
      <button className="btn primary" type="submit" disabled={blocked}>{t('workspace.save')}</button>
      {stale&&<button className="btn" type="button" disabled={task.busy} onClick={()=>{
        input.current?.focus();
        void task.run(async()=>adopt(await get<Retention>(path)));
      }}>{w('reloadLimits')}</button>}
    </div>
  </form>;
}

function limitDraft(data:UsageData) {
  const inherit='inherit' in data&&data.inherit;
  return {inherit,limit:inherit?'':data.monthlyLimit?.toString()??''};
}

function UsageForm({initial,base,editable}:UsageProps&{initial:UsageData}) {
  const w=useWords();
  const {locale,number}=useText();
  const task=useTask();
  const save=useRef<HTMLButtonElement>(null);
  const [data,setData]=useState(initial);
  const [draft,setDraft]=useState(()=>limitDraft(initial));
  const [stale,setStale]=useState(false);
  const project='inherit' in data?data:undefined;
  const cap=data.monthlyLimit;
  const exhausted=project?.limitExhausted===true;
  const percentage=cap?Math.min(100,Math.floor(data.executions*100/cap)):0;
  const blocked=task.busy||stale;
  const displayLimit=(limit:number|null)=>limit===null?w('unlimited'):number(limit);

  function adopt(next:UsageData) {
    setData(next);
    setDraft(limitDraft(next));
    setStale(false);
  }

  return <section className="automation-usage">
    <div className="automation-usage-head">
      <h3>{w('usageHeading')}</h3>
      <time className="muted" dateTime={data.month.slice(0,7)}>
        {formatCalendarDay(data.month,locale,{month:'long',day:undefined})}
      </time>
    </div>
    <dl className="automation-metrics">
      <div><dt>{w('executions')}</dt><dd>{exhausted?w('limitExhausted'):number(data.executions)}</dd></div>
      <div><dt>{w('executionLimit')}</dt><dd>{displayLimit(cap)}</dd></div>
      {'steps' in data&&<div><dt>{w('completedSteps')}</dt><dd>{number(data.steps)}</dd></div>}
    </dl>
    {!exhausted&&cap!==null&&cap>0&&<progress aria-label={w('executions')} value={Math.min(data.executions,cap)} max={cap}/>}
    {!exhausted&&percentage>=80&&<p role="status" className="notice">{w('thresholdNotice',{n:number(percentage)})}</p>}
    {editable&&<form className="automation-block automation-limit-form" aria-busy={task.busy} onSubmit={event=>{
      event.preventDefault();
      if(blocked) return;
      void task.run(async()=>{
        const version=data.version;
        const limit=draft.limit===''?null:Number(draft.limit);
        try {
          const next=project
            ? await send<UsageData>(base+'/limits','PUT',automationProjectLimitsSchema,
              {version,inherit:draft.inherit,monthlyLimit:draft.inherit?null:limit})
            : await send<UsageData>(base+'/limits','PUT',automationLimitsSchema,{version,monthlyLimit:limit});
          adopt(next);
        } catch(error) {
          if(codeOf(error)==='AUTOMATION_LIMITS_CHANGED') setStale(true);
          throw error;
        }
      },'workspace.saved');
    }}>
      <h3>{w('limits')}</h3>
      {project&&<div className="automation-limit-inheritance">
        <Toggle label={w('inheritLimit')} checked={draft.inherit} disabled={task.busy}
          change={inherit=>setDraft({...draft,inherit})}/>
        <small className="muted">{w('defaultProjectLimit',{limit:displayLimit(project.defaultMonthlyLimit)})}</small>
      </div>}
      {!draft.inherit&&<Input type="number" label={w(project?'projectMonthlyLimit':'siteMonthlyLimit')} hint="automation.limitHint"
        min={0} max={automationMonthlyLimitMax} step={1} readOnly={task.busy} value={draft.limit}
        onChange={event=>setDraft({...draft,limit:event.currentTarget.value})}/>}
      <Notice {...task}/>
      <div className="button-row">
        <button type="submit" className="btn primary" ref={save} aria-disabled={blocked}>{w('saveLimits')}</button>
        {stale&&<button type="button" className="btn" disabled={task.busy} onClick={()=>{
          save.current?.focus();
          void task.run(async()=>adopt(await get<UsageData>(base+'/usage')));
        }}>{w('reloadLimits')}</button>}
      </div>
    </form>}
  </section>;
}
