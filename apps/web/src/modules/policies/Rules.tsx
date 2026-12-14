import {useEffect,useRef,useState,type ReactNode} from 'react';
import {classificationSchema,policyBlockSchema,type AccessPolicySettings} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field,Input,Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {Buttons,Check,DirectoryOptions,Group,ListInput,ProjectSet,RestrictedList,lines,useSelectedEntries} from './controls';

type DataRule=AccessPolicySettings['dataRules'][number];
type AuthRule=AccessPolicySettings['authenticationRules'][number];
const newData:DataRule={name:'',blocks:[],projectIds:[],exceptProjectIds:[],classifications:[]};
const newAuth:AuthRule={name:'',external:true,groupId:null,blockTokens:false,requireMfa:false,requireSso:false,sessionHours:null,passwordMinLength:null};
type EditProps<R>={rule:R;submit:(rule:R)=>void;cancel:()=>void;busy:boolean};
type CollectionProps<R>={rules:R[];save:(rules:R[])=>Promise<void>};

function RuleList<R extends {name:string}>({rules,save,defaults,kind,summary,editor}:CollectionProps<R>&{
  defaults:R;kind:'data'|'authentication';summary:(rule:R)=>ReactNode;editor:(props:EditProps<R>)=>ReactNode;
}) {
  const {t}=useText();
  const [index,edit]=useState<number|null>(null);
  const task=useTask();
  const panel=useRef<HTMLElement>(null);
  const lastButton=useRef<HTMLButtonElement|null>(null);
  function finish() {
    edit(null);
    requestAnimationFrame(()=>lastButton.current?.isConnected?lastButton.current.focus():panel.current?.querySelector('button')?.focus());
  }
  function start(at:number,button:HTMLButtonElement) {
    task.clear();lastButton.current=button;
    edit(at);
  }
  useEffect(()=>{
    if (index!==null) panel.current?.querySelector<HTMLInputElement>('input[name="policyName"]')?.focus();
  },[index]);
  return <section ref={panel} className="panel policy-panel">
    <div className="policy-heading"><h2>{t(index!==null?(index===rules.length?'policies.newRule':'policies.edit'):(kind==='data'?'policies.dataHeading':'policies.authHeading'))}</h2>
      {index===null&&<button className="btn" onClick={event=>start(rules.length,event.currentTarget)}><Icon name="plus"/>{t('policies.add')}</button>}</div>
    {index===null?<><p className="muted">{t(kind==='data'?'policies.dataHint':'policies.authHint')}</p>
      {rules.length===0?<p className="policy-empty">{t('policies.rulesEmpty')}</p>:<ul className="policy-rules">
        {rules.map((rule,i)=><li key={i}><button type="button" className="policy-rule-title" onClick={event=>start(i,event.currentTarget)}>
          {rule.name}<Icon name="chevron"/></button>{summary(rule)}</li>)}
      </ul>}</>:<>
      {editor({rule:rules[index]??defaults,busy:task.busy,cancel:finish,submit:value=>{
        void task.run(async ()=>{
          const next=rules.slice();next[index]=value;
          await save(next);finish();
        },'workspace.saved');
      }})}
      {index<rules.length&&<div><button type="button" className="text-btn danger" disabled={task.busy} onClick={()=>{
        if (window.confirm(t('policies.confirmRemove',{name:rules[index]!.name})))
          void task.run(async()=>{await save(rules.filter((_,i)=>i!==index));finish();},'workspace.saved');
      }}>{t('policies.remove')}</button></div>}
    </>}
    <Notice {...task}/>
    {task.error==='CONFLICT'&&<div><p>{t('policies.stale')}</p>
      <button type="button" className="text-btn" onClick={()=>window.location.reload()}>{t('policies.reload')}</button></div>}
  </section>;
}

function toggle<T>(items:T[],item:T,enabled:boolean) {
  return enabled?[...items,item]:items.filter(entry=>entry!==item);
}
function DataEditor({rule,submit,cancel,busy}:EditProps<DataRule>) {
  const {t}=useText();
  const [draft,setDraft]=useState(rule);
  const [keys,setKeys]=useState(rule.appKeys?.join('\n')??'');
  const appBlock=draft.blocks.includes('apps')||draft.blocks.includes('spreadsheets');
  return <form className="policy-form" onSubmit={event=>{
    event.preventDefault();submit({...draft,appKeys:appBlock?lines(keys):[]});
  }}>
    <Input name="policyName" label={t('policies.name')} required maxLength={120} value={draft.name}
      onChange={event=>setDraft({...draft,name:event.currentTarget.value})}/>
    <Group title={t('policies.blocks')}><div className="policy-grid">{policyBlockSchema.options.map(block=>
      <Check key={block} label={t(`policies.block.${block}`)} checked={draft.blocks.includes(block)}
        change={enabled=>setDraft({...draft,blocks:toggle(draft.blocks,block,enabled)})}/>)}</div>
      {appBlock&&<ListInput label={t('policies.apps')} hint="policies.appsHint" value={keys} change={setKeys}/>}
    </Group>
    <Group title={t('policies.scope')}><p className="muted">{t('policies.scopeHint')}</p>
      <ProjectSet label={t('policies.projects')} ids={draft.projectIds} change={projectIds=>setDraft({...draft,projectIds})}/>
      <strong className="policy-label">{t('policies.classes')}</strong>
      <div className="policy-grid">{classificationSchema.options.map(level=><Check key={level} label={t(`policies.level.${level}`)}
        checked={draft.classifications.includes(level)} change={enabled=>setDraft({...draft,classifications:toggle(draft.classifications,level,enabled)})}/>)}</div>
      <ProjectSet label={t('policies.except')} ids={draft.exceptProjectIds} change={exceptProjectIds=>setDraft({...draft,exceptProjectIds})}/>
    </Group>
    <Buttons busy={busy} invalid={draft.blocks.length===0||!draft.name.trim()} cancel={cancel}/>
  </form>;
}

function AuthEditor({rule,submit,cancel,busy}:EditProps<AuthRule>) {
  const {t}=useText();
  const [draft,setDraft]=useState(rule);
  return <form className="policy-form" onSubmit={event=>{event.preventDefault();submit(draft);}}>
    <Input name="policyName" label={t('policies.name')} required maxLength={120} value={draft.name}
      onChange={event=>setDraft({...draft,name:event.currentTarget.value})}/>
    <Field label={t('policies.accounts')}><select value={draft.external?'external':'group'} onChange={event=>{
      setDraft({...draft,external:event.currentTarget.value==='external',groupId:null});
    }}><option value="external">{t('policies.external')}</option><option value="group">{t('policies.group')}</option></select></Field>
    {!draft.external&&<DirectoryOptions kind="groups" label={t('policies.group')} value={draft.groupId??''}
      blank={t('permissions.select')} change={id=>setDraft({...draft,groupId:id||null})}/>}
    <div className="policy-form">{([['requireMfa','mfa'],['requireSso','sso'],['blockTokens','tokens']] as const).map(([key,label])=>
      <Check key={key} label={t(`policies.${label}`)} checked={draft[key]} change={value=>setDraft({...draft,[key]:value})}/>)}</div>
    <div className="policy-grid">{([['sessionHours','hours',1,8760],['passwordMinLength','length',10,256]] as const).map(([key,label,min,max])=>
      <Input key={key} label={t(`policies.${label}`)} hint="policies.inherit" type="number" min={min} max={max} value={draft[key]??''}
        onChange={event=>setDraft({...draft,[key]:event.currentTarget.value===''?null:event.currentTarget.valueAsNumber})}/>)}</div>
    <Buttons cancel={cancel} busy={busy} invalid={!draft.name.trim()||(!draft.external&&!draft.groupId)}/>
  </form>;
}
export function DataRules(props:CollectionProps<DataRule>) {
  const {t,number}=useText();
  return <RuleList {...props} defaults={newData} kind="data" editor={props=><DataEditor {...props}/>} summary={rule=><>
    <p className="muted">{[...rule.classifications.map(level=>t(`policies.level.${level}`)),
      ...(rule.projectIds.length?[t('policies.limited',{count:number(rule.projectIds.length)})]:[]),
      ...(!rule.classifications.length&&!rule.projectIds.length?[t('policies.allSite')]:[]),
      ...(rule.exceptProjectIds.length?[t('policies.excluded',{count:number(rule.exceptProjectIds.length)})]:[])].join(' · ')}</p>
    <RestrictedList labels={rule.blocks.map(block=>t(`policies.block.${block}`))}/>
  </>}/>;
}
export function AuthRules(props:CollectionProps<AuthRule>) {
  const {t,number}=useText();
  const groups=useSelectedEntries('groups',props.rules.flatMap(rule=>rule.groupId?[rule.groupId]:[]));
  return <><Notice error={groups.error}/><RuleList {...props} defaults={newAuth} kind="authentication" editor={props=><AuthEditor {...props}/>} summary={rule=><>
    <p className="muted">{rule.external?t('policies.external'):groups.items.find(group=>group.id===rule.groupId)?.name??t('policies.group')}</p>
    <RestrictedList labels={[...(rule.requireMfa?[t('policies.mfa')]:[]),...(rule.requireSso?[t('policies.sso')]:[]),
      ...(rule.blockTokens?[t('policies.tokens')]:[]),...(rule.sessionHours?[t('policies.hours')+' · '+number(rule.sessionHours)]:[]),
      ...(rule.passwordMinLength?[t('policies.length')+' · '+number(rule.passwordMinLength)]:[])]}/>
  </>}/></>;
}
