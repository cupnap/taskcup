import {useId,useState} from 'react';
import {directorySyncLdapChangeSchema,type directorySyncResourceSchema,type DirectorySyncRun,type DirectorySyncSource} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {Field,Input,Loading,Notice} from '../../ui/components';
import {usePages,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {sourcePath} from './SourceForm';

type Resource = ReturnType<typeof directorySyncResourceSchema.parse>;
type Change = ReturnType<typeof directorySyncLdapChangeSchema.parse>;
type Category = 'users'|'groups';
type LdapSource = Extract<DirectorySyncSource,{provider:'ldap'}>;
type Member = {type:'User'|'Group';resource:Resource};
const loginPattern = '[A-Za-z0-9][A-Za-z0-9._\\-]{0,19}';

function formText(data:FormData,field:string) {
  const value = data.get(field);
  return typeof value==='string'?value:'';
}

export function LdapWrite({source,queued,close}:{source:LdapSource;queued:()=>void;close:()=>void}) {
  const {t} = useText();
  const title = useId();
  const base = sourcePath+'/'+source.id;
  const task = useTask();
  const [category,setCategory] = useState<Category>('users');
  const [selected,select] = useState<Resource>();
  const [creating,setCreating] = useState(false);
  const posix = source.config.vendor==='ldap' && source.config.memberAttribute?.toLowerCase()==='memberuid';
  const allowNested = source.config.nested && !posix;
  function submit(change:Change) {
    void task.run(async()=>{
      await send<DirectorySyncRun>(base+'/ldap-write','POST',directorySyncLdapChangeSchema,change);
      setCreating(false);
      queued();
    },'directory-sync.writeQueued');
  }
  return <section className="panel directory-sync-panel" aria-labelledby={title}>
    <div className="directory-sync-heading">
      <h2 id={title}>{t('directory-sync.writeFor',{name:source.name})}</h2>
      <button className="icon-btn" type="button" aria-label={t('integrations.close')} onClick={close}><Icon name="close" /></button>
    </div>
    <p className="muted">{t('directory-sync.writeHelp')}</p>
    <div className="directory-sync-fields">
      <Field label={t('directory-sync.resourceKind')}><select value={category} autoFocus onChange={event=>{
        setCategory(event.target.value==='groups'?'groups':'users');
        select(undefined);
        setCreating(false);
        task.clear();
      }}>
        <option value="users">{t('permissions.users')}</option>
        <option value="groups">{t('permissions.groups')}</option>
      </select></Field>
      <button className="btn directory-sync-create-entry" type="button" disabled={task.busy || creating} onClick={()=>{
        select(undefined);
        task.clear();
        setCreating(true);
      }}><Icon name="plus" />{t(category==='users'?'directory-sync.createUser':'directory-sync.createGroup')}</button>
    </div>
    <Notice {...task} />
    {creating ? <CreateRecord key={category} source={source} base={base} category={category} posix={posix}
      allowNested={allowNested} busy={task.busy} submit={submit} cancel={()=>setCreating(false)} /> :
      <ResourcePicker key={category} base={base} category={category} selected={selected} select={resource=>{
        select(resource);
        task.clear();
      }} label={t('directory-sync.resource')} />}
    {selected && <>
      <RecordForm key={'record:'+selected.id} record={selected} category={category} busy={task.busy} submit={submit} />
      {category==='groups' ? <MembershipForm key={'membership:'+selected.id} group={selected} base={base}
        allowNested={allowNested} busy={task.busy} submit={submit} /> :
        <PasswordForm key={'password:'+selected.id} id={selected.id} busy={task.busy} submit={submit} />}
    </>}
  </section>;
}

function ResourcePicker({base,category,selected,select,label}:{
  base:string;category:Category;selected?:Resource;select:(resource:Resource|undefined)=>void;label:string;
}) {
  const {t} = useText();
  const [search,setSearch] = useState('');
  const query = search ? '?'+new URLSearchParams({q:search}) : '';
  const records = usePages<Resource>(base+'/resources/'+category+query);
  const items = selected && !records.items.some(item=>item.id===selected.id) ? [selected,...records.items] : records.items;
  return <div className="directory-sync-picker">
    <Input type="search" label={t('permissions.pair',{first:t('permissions.search'),second:label})}
      value={search} maxLength={254} onChange={event=>setSearch(event.target.value)} />
    <Field label={label}><select value={selected?.id ?? ''} onChange={event=>select(items.find(item=>item.id===event.target.value))}>
      <option value="">{t('permissions.select')}</option>
      {items.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
    </select></Field>
    <Notice error={records.error} />
    {!records.loaded && !records.error && <Loading />}
    {records.loaded && !items.length && <p className="muted">{t(search?'permissions.noResults':'directory-sync.noResources')}</p>}
    {records.hasMore && <button className="text-btn" type="button" disabled={records.busy} onClick={records.more}>{t('workspace.more')}</button>}
  </div>;
}

function RecordForm({record,category,busy,submit}:{
  record:Resource;category:Category;busy:boolean;submit:(change:Change)=>void;
}) {
  const {t} = useText();
  const [name,setName] = useState(record.name);
  const [email,setEmail] = useState(record.email ?? '');
  const [active,setActive] = useState(record.active ?? false);
  const user = category==='users';
  const changes = name.trim()!==record.name || (user && (email.trim()!==record.email || active!==record.active));
  return <form className="directory-sync-write-form" onSubmit={event=>{
    event.preventDefault();
    if (!changes) return;
    submit(user ? {operation:'user-update',id:record.id,
      name:name.trim()===record.name?undefined:name,
      email:email.trim()===record.email?undefined:email,
      active:active===record.active?undefined:active,
    } : {operation:'group-update',id:record.id,name});
  }}>
    <div className="directory-sync-fields">
      <Input label={t(user?'directory-sync.displayName':'directory-sync.groupName')} required maxLength={120}
        value={name} onChange={event=>setName(event.target.value)} />
      {user && <Input label={t('mfa.email')} type="email" required maxLength={254}
        value={email} onChange={event=>setEmail(event.target.value)} />}
    </div>
    {user && <label className="directory-sync-check"><input type="checkbox" checked={active}
      onChange={event=>setActive(event.target.checked)} />{t('directory-sync.activeUser')}</label>}
    <div className="button-row">
      <button className="btn primary" disabled={busy || !changes}>{t('directory-sync.writeSubmit')}</button>
      <button className="text-btn danger" type="button" disabled={busy} onClick={()=>{
        if (window.confirm(t('directory-sync.deleteEntryConfirm',{name:record.name})))
          submit({operation:user?'user-delete':'group-delete',id:record.id});
      }}>{t('directory-sync.deleteEntry')}</button>
    </div>
  </form>;
}

function CreateRecord({source,base,category,posix,allowNested,busy,submit,cancel}:{
  source:LdapSource;base:string;category:Category;posix:boolean;allowNested:boolean;busy:boolean;
  submit:(change:Change)=>void;cancel:()=>void;
}) {
  const {t} = useText();
  const [initial,setInitial] = useState<Member>();
  const user = category==='users';
  const ad = source.config.vendor==='ad';
  const memberRequired = !user && !ad && !posix;
  return <form className="directory-sync-write-form" onSubmit={event=>{
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const name = formText(data,'name');
    if (user) submit({operation:'user-create',name,username:formText(data,'username'),
      surname:formText(data,'surname'),email:formText(data,'email')});
    else submit({operation:'group-create',name,
      accountName:ad?formText(data,'accountName'):undefined,
      gidNumber:posix?Number(data.get('gidNumber')):undefined,
      initialMember:initial?{id:initial.resource.id,type:initial.type}:undefined,
    });
  }}>
    <div className="directory-sync-fields">
      <Input label={t(user?'directory-sync.displayName':'directory-sync.groupName')} name="name" maxLength={120} required autoFocus />
      {user ? <>
        <Input label={t('directory-sync.surname')} name="surname" maxLength={120} required />
        <Input label={t('directory-sync.username')} name="username" dir="ltr" pattern={loginPattern} maxLength={20} required />
        <Input label={t('mfa.email')} name="email" type="email" maxLength={254} required />
      </> : <>
        {ad && <Input label={t('directory-sync.groupAccount')} name="accountName" dir="ltr" pattern={loginPattern} maxLength={20} required />}
        {posix && <Input label={t('directory-sync.posixId')} name="gidNumber" type="number" min={1} max={2147483647} required />}
      </>}
    </div>
    {!user && <fieldset className="directory-sync-fieldset">
      <legend>{t(memberRequired?'directory-sync.requiredMember':'directory-sync.initialMember')}</legend>
      <MemberPicker base={base} allowNested={allowNested} selected={initial} select={setInitial} />
    </fieldset>}
    <div className="button-row">
      <button className="btn primary" disabled={busy || (memberRequired && !initial)}>{t('directory-sync.writeSubmit')}</button>
      <button className="btn" type="button" disabled={busy} onClick={cancel}>{t('workspace.cancel')}</button>
    </div>
  </form>;
}

function PasswordForm({id,busy,submit}:{id:string;busy:boolean;submit:(change:Change)=>void}) {
  const {t} = useText();
  return <details className="directory-sync-advanced"><summary>{t('directory-sync.passwordReset')}</summary>
    <form className="directory-sync-write-form" onSubmit={event=>{
      event.preventDefault();
      const form = event.currentTarget;
      const password = new FormData(form).get('password');
      form.reset();
      if (typeof password==='string') submit({operation:'password-reset',id,password});
    }}>
      <Input label={t('directory-sync.newPassword')} name="password" type="password" autoComplete="new-password"
        minLength={10} maxLength={256} required />
      <div className="button-row"><button className="btn" disabled={busy}>{t('directory-sync.passwordReset')}</button></div>
    </form>
  </details>;
}

function MemberPicker({base,allowNested,selected,select}:{
  base:string;allowNested:boolean;selected?:Member;select:(member:Member|undefined)=>void;
}) {
  const {t} = useText();
  const [type,setType] = useState<'User'|'Group'>('User');
  return <>
    {allowNested && <Field label={t('directory-sync.memberKind')}><select value={type} onChange={event=>{
      setType(event.target.value==='Group'?'Group':'User');
      select(undefined);
    }}>
      <option value="User">{t('permissions.user')}</option>
      <option value="Group">{t('permissions.group')}</option>
    </select></Field>}
    <ResourcePicker key={type} base={base} category={type==='User'?'users':'groups'} selected={selected?.resource}
      select={resource=>select(resource?{type,resource}:undefined)} label={t('directory-sync.member')} />
  </>;
}

function MembershipForm({group,base,allowNested,busy,submit}:{
  group:Resource;base:string;allowNested:boolean;busy:boolean;submit:(change:Change)=>void;
}) {
  const {t} = useText();
  const [member,setMember] = useState<Member>();
  const canSubmit = member && member.resource.id!==group.id;
  return <fieldset className="directory-sync-fieldset">
    <legend>{t('directory-sync.writeMembership')}</legend>
    <MemberPicker base={base} allowNested={allowNested} selected={member} select={setMember} />
    <div className="button-row">
      {([true,false] as const).map(add=><button key={String(add)} className="btn" type="button" disabled={busy || !canSubmit}
        onClick={()=>canSubmit && submit({operation:'group-member',id:group.id,memberId:member.resource.id,memberType:member.type,add})}>
        {t(add?'directory-sync.addChild':'directory-sync.removeMember')}
      </button>)}
    </div>
  </fieldset>;
}
