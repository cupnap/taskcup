import {useState,type FormEvent,type ReactNode} from 'react';
import {apiLimitUpdateSchema,type ApiLimitDetails,type ApiLimitPolicy,type ApiLimitRestriction} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Field,Input,Loading,Notice,Title} from '../../ui/components';
import {usePages,useResource,useTask} from '../../ui/hooks';

const path = '/admin/api-limits';
type BucketKey = 'burst'|'user'|'session'|'ip';
type BucketProps = {[Name in BucketKey]:{name:Name;value:ApiLimitPolicy[Name]}}[BucketKey];
type Person = {id:string;name:string;active:boolean};
type UserRule = NonNullable<ApiLimitPolicy['user']>;
type Exception = Pick<Person,'id'|'name'> & {rule:UserRule|'unlimited'};
const defaultBucket = {capacity:60,refillPerMinute:60};
const defaultIpv6Prefix = 64;

export function ApiLimitSettings() {
  const {t} = useText();
  const {user} = useSession();
  const actions = user?.actions ?? [];
  const inspect = actions.includes('api-limits.inspect');
  const edit = actions.includes('api-limits.manage');
  const policy = useResource<ApiLimitDetails>(inspect ? path : null);
  const [revision,setRevision] = useState(0);
  return <>
    <Title title={t('api-limits.title')}/>
    {!inspect ? <Notice error="FORBIDDEN"/> : <div className="api-limits stack">
      <p className="muted">{t('api-limits.intro')}</p>
      <Notice error={policy.error}/>
      {policy.data ? <Policy key={policy.data.version} initial={policy.data} edit={edit}
        reload={policy.refresh} onSave={()=>setRevision(value=>value+1)}/>
        : !policy.error && <Loading/>}
      <Restrictions revision={revision} refresh={()=>setRevision(value=>value+1)}/>
    </div>}
  </>;
}

function SettingGroup({name,enable,setEnabled,children}:{
  name:'points'|'issue'|BucketKey;enable:boolean;setEnabled:(value:boolean)=>void;children:ReactNode;
}) {
  const {t} = useText();
  return <fieldset className="panel api-limits-group">
    <legend>{t(`api-limits.${name}`)}</legend>
    <p className="muted">{t(`api-limits.${name}Hint`)}</p>
    <label className="api-limits-switch">
      <input type="checkbox" checked={enable} onChange={event=>setEnabled(event.currentTarget.checked)}/>
      {t('api-limits.enable')}
    </label>
    {enable && <div className="api-limits-inputs">{children}</div>}
  </fieldset>;
}

function BucketFields({name,value}: {name:string;value?:typeof defaultBucket}) {
  const {t} = useText();
  return <>
    <Input name={name+'.capacity'} label={t('api-limits.capacity')} type="number" min={1} max={1000000} required
      defaultValue={(value ?? defaultBucket).capacity}/>
    <Input name={name+'.refill'} label={t('api-limits.refill')} type="number" min={1} max={1000000} required
      defaultValue={(value ?? defaultBucket).refillPerMinute}/>
  </>;
}

function BudgetBucket({name,value}: BucketProps) {
  const {t} = useText();
  const [enabled,setEnabled] = useState(value!==null);
  const [blocked,setBlocked] = useState(value==='blocked');
  return <SettingGroup name={name} enable={enabled} setEnabled={setEnabled}>
    {name==='user' && <label className="api-limits-switch api-limits-block">
      <input type="checkbox" name="user.blocked" checked={blocked} onChange={event=>setBlocked(event.currentTarget.checked)}/>
      {t('api-limits.blockAll')}
    </label>}
    {!blocked && <BucketFields name={name} value={typeof value==='object' ? value ?? undefined : undefined}/>}
    {name==='ip' && <Input name="ip.ipv6Prefix" label={t('api-limits.ipv6Prefix')} type="number" min={1} max={128} step={1}
      required defaultValue={value?.ipv6Prefix ?? defaultIpv6Prefix}/>}
  </SettingGroup>;
}

function Policy({initial,edit,reload,onSave}:{
  initial:ApiLimitDetails;edit:boolean;reload:()=>void;onSave:()=>void;
}) {
  const {t} = useText();
  const task = useTask();
  const [policy,setPolicy] = useState(initial);
  const [points,setPoints] = useState(initial.pointsPerHour!==null);
  const [issue,setIssue] = useState(initial.issue!==null);
  const [exempt,setExempt] = useState<Exception[]>(()=>[...initial.exemptUserIds,...Object.keys(initial.userOverrides)].map(id=>({
    id,name:initial.exemptUsers.find(person=>person.id===id)?.name ?? t('api-limits.inactive'),
    rule:initial.userOverrides[id] ?? 'unlimited',
  })));
  const [invalid,setInvalid] = useState(false);
  function save(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (task.busy || !edit) return;
    const form = new FormData(event.currentTarget);
    const bucket = (name:string) => form.has(name+'.capacity')
      ? {capacity:Number(form.get(name+'.capacity')),refillPerMinute:Number(form.get(name+'.refill'))} : null;
    const network = bucket('ip');
    const ipv6Prefix = Number(form.get('ip.ipv6Prefix'));
    const ip = network && {
      ...network,
      ...(ipv6Prefix!==defaultIpv6Prefix || policy.ip?.ipv6Prefix!==undefined ? {ipv6Prefix} : {}),
    };
    const windows = issue ? {short:Number(form.get('issue.short')),long:Number(form.get('issue.long'))} : null;
    setInvalid(!!windows && windows.long<windows.short);
    if (windows && windows.long<windows.short) return;
    const ids = exempt.filter(person=>person.rule==='unlimited').map(person=>person.id);
    const overrides = Object.fromEntries(exempt.flatMap(({id,rule})=>rule==='unlimited' ? [] :
      [[id,rule==='blocked' ? rule : bucket('exempt.'+id)!]]));
    void task.run(async ()=>{
      setPolicy(await send<ApiLimitDetails>(path,'PUT',apiLimitUpdateSchema,{
        version:policy.version,pointsPerHour:points ? Number(form.get('points')) : null,
        burst:bucket('burst'),user:form.has('user.blocked') ? 'blocked' : bucket('user'),
        session:bucket('session'),ip,issue:windows,
        exemptUserIds:ids,userOverrides:overrides,
      }));
      onSave();
    },'workspace.saved');
  }
  return <form className="stack" onSubmit={save}>
    <fieldset className="api-limits-form" disabled={!edit || task.busy}>
      <div className="api-limits-grid">
        <SettingGroup name="points" enable={points} setEnabled={setPoints}>
          <Input name="points" label={t('api-limits.pointsField')} type="number" min={3} max={1000000}
            required defaultValue={policy.pointsPerHour ?? 65000}/>
        </SettingGroup>
        <BudgetBucket name="burst" value={policy.burst}/>
        <SettingGroup name="issue" enable={issue} setEnabled={setIssue}>
          <Input name="issue.short" label={t('api-limits.short')} type="number" min={1} max={100}
            required defaultValue={policy.issue?.short ?? 20}/>
          <Input name="issue.long" label={t('api-limits.long')} type="number" min={1} max={1000}
            required defaultValue={policy.issue?.long ?? 100}/>
        </SettingGroup>
        <BudgetBucket name="user" value={policy.user}/>
        <BudgetBucket name="session" value={policy.session}/>
        <BudgetBucket name="ip" value={policy.ip}/>
      </div>
      <Exemptions people={exempt} add={person=>setExempt(prior=>[...prior,{...person,rule:'unlimited'}])}
        change={(id,rule)=>setExempt(prior=>prior.map(person=>person.id===id ? {...person,rule} : person))}
        remove={id=>setExempt(prior=>prior.filter(person=>person.id!==id))} edit={edit}/>
    </fieldset>
    {invalid && <p role="alert" className="notice error">{t('api-limits.invalidWindows')}</p>}
    <Notice error={task.error} success={task.success}/>
    {edit && <div className="button-row">
      <button className="btn primary" disabled={task.busy}>{t('workspace.save')}</button>
      {task.error==='CONFLICT' && <button className="btn" type="button" onClick={reload}>{t('api-limits.reload')}</button>}
    </div>}
  </form>;
}

function Exemptions({people,add,change,remove,edit}:{
  people:Exception[];add:(person:Person)=>void;change:(id:string,rule:Exception['rule'])=>void;remove:(id:string)=>void;edit:boolean;
}) {
  const {t} = useText();
  const [query,setQuery] = useState('');
  const [selected,select] = useState('');
  const users = usePages<Person>(edit ? '/users?'+new URLSearchParams({q:query}) : null);
  const candidates = users.items.filter(user=>user.active && !people.some(person=>person.id===user.id));
  const choice = candidates.find(person=>person.id===selected);
  return <section className="panel api-limits-section stack">
    <div><h2>{t('api-limits.exceptions')}</h2><p className="muted">{t('api-limits.exceptionsHint')}</p></div>
    {people.length ? <ul className="api-limits-people">{people.map(({id,name,rule})=><li key={id}>
      <fieldset className="api-limits-exception">
        <legend>{name}</legend>
        <div className="api-limits-inputs">
          <Field label={t('api-limits.exceptionRule')}>
            <select value={typeof rule==='object' ? 'custom' : rule} onChange={event=>{
              const value=event.currentTarget.value;
              if (value==='unlimited' || value==='blocked') change(id,value);
              else change(id,defaultBucket);
            }}>
              <option value="unlimited">{t('api-limits.unlimited')}</option>
              <option value="custom">{t('api-limits.custom')}</option>
              <option value="blocked">{t('api-limits.blockAll')}</option>
            </select>
          </Field>
          {typeof rule==='object' && <BucketFields name={'exempt.'+id} value={rule}/>}
          {edit && <button className="text-btn" type="button" onClick={()=>remove(id)}
            aria-label={t('api-limits.remove',{name})}>{t('api-limits.removeButton')}</button>}
        </div>
      </fieldset>
    </li>)}</ul> : <p className="muted">{t('api-limits.noExceptions')}</p>}
    {edit && <>
      <div className="api-limits-picker">
        <Input label={t('api-limits.search')} type="search" value={query} maxLength={120}
          onChange={event=>{setQuery(event.currentTarget.value);select('');}}/>
        <Field label={t('api-limits.choose')}><select value={choice?.id ?? ''} onChange={event=>select(event.currentTarget.value)}>
          <option value="">{t('projects.chooseUser')}</option>
          {candidates.map(person=><option value={person.id} key={person.id}>{person.name}</option>)}
        </select></Field>
        <button className="btn" type="button" disabled={!choice || people.length>=1000} onClick={()=>{
          if (choice) {add(choice);select('');setQuery('');}
        }}>{t('api-limits.add')}</button>
      </div>
      {query && users.loaded && !candidates.length && <p role="status" className="muted">{t('projects.noPeople')}</p>}
      {users.hasMore && <button className="text-btn" type="button" onClick={users.more} disabled={users.busy}>{t('workspace.more')}</button>}
      <Notice error={users.error}/>
    </>}
  </section>;
}

function Restrictions({revision,refresh}:{revision:number;refresh:()=>void}) {
  const {t,date} = useText();
  const list = usePages<ApiLimitRestriction>(path+'/restricted',revision);
  return <section className="panel api-limits-section stack">
    <div className="api-limits-restricted-heading">
      <div><h2>{t('api-limits.restricted')}</h2><p className="muted">{t('api-limits.restrictedHint')}</p></div>
      <button className="btn" type="button" onClick={refresh} disabled={list.busy}>{t('api-limits.refresh')}</button>
    </div>
    <Notice error={list.error}/>
    {!list.loaded && !list.error && <Loading/>}
    {list.loaded && !list.items.length && <p className="muted">{t('api-limits.noneRestricted')}</p>}
    {list.items.length>0 && <ul className="api-limits-restrictions">
      {list.items.map((entry,index)=><li key={entry.userId+':'+entry.kind+':'+index}>
        <div><strong>{entry.userName}</strong><span className="muted">{t(`api-limits.scope.${entry.kind}`)}</span></div>
        <time dateTime={entry.retryAt}>{t('api-limits.retryAt')} {date(entry.retryAt)}</time>
      </li>)}
    </ul>}
    {list.hasMore && <button className="text-btn" type="button" onClick={list.more} disabled={list.busy}>{t('workspace.more')}</button>}
  </section>;
}
