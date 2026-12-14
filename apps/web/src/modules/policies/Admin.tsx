import {useState} from 'react';
import {Link,useSearchParams} from 'react-router-dom';
import {accessPolicySettingsSchema,type AccessPolicySettings,type User} from '@taskcup/shared';
import {command,send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Field,Input,Loading,Notice,Title} from '../../ui/components';
import {usePages,useResource,useTask} from '../../ui/hooks';
import {AuthRules,DataRules} from './Rules';
import {Buttons,Check,Group,ListInput,DirectoryOptions,lines} from './controls';

const settingsPath='/admin/policies';
const sections=['data','authentication','network','guests'] as const;
type Section=typeof sections[number];

export function PolicyAdmin() {
  const {t}=useText();
  const {user}=useSession();
  const [params]=useSearchParams();
  const section=sections.find(section=>section===params.get('section'))??'data';
  const allowed=user?.actions?.includes('policies.manage');
  const {data,error}=useResource<AccessPolicySettings>(allowed&&section!=='guests'?settingsPath:null);
  return <><Title title={t('policies.title')}/>
    {!allowed?<Notice error="FORBIDDEN"/>:<div className="policies">
      <nav className="policy-nav" aria-label={t('policies.title')}>{sections.map(key=>
        <Link key={key} to={'?section='+key} aria-current={key===section?'page':undefined}>{t(`policies.${key}`)}</Link>)}</nav>
      {section==='guests'?<Guests/>:error?<Notice error={error}/>:data?<Settings policy={data} section={section}/>:<Loading/>}
    </div>}
  </>;
}
function Settings({policy,section}:{policy:AccessPolicySettings;section:Exclude<Section,'guests'>}) {
  const [settings,set]=useState(policy);
  async function save(input:Partial<AccessPolicySettings>) {
    const next=await send<AccessPolicySettings>(settingsPath,'PUT',accessPolicySettingsSchema,{...settings,...input});
    set(next);
  }
  if (section==='data') return <DataRules rules={settings.dataRules} save={dataRules=>save({dataRules})}/>;
  if (section==='authentication') return <AuthRules rules={settings.authenticationRules} save={authenticationRules=>save({authenticationRules})}/>;
  return <Network settings={settings} save={save}/>;
}
function Network({settings,save}:{settings:AccessPolicySettings;save:(settings:Partial<AccessPolicySettings>)=>Promise<void>}) {
  const {t}=useText();
  const task=useTask();
  const [anonymous,setAnon]=useState(settings.anonymous);
  const [ips,setIps]=useState(settings.ipAllowlist.join('\n'));
  const [domains,setDomains]=useState(settings.outgoingDomains.join('\n'));
  return <form className="panel policy-panel" onSubmit={event=>{
    event.preventDefault();void task.run(()=>save({anonymous,ipAllowlist:lines(ips),outgoingDomains:lines(domains)}),'workspace.saved');
  }}><h2>{t('policies.network')}</h2>
    <Group title={t('policies.inbound')}><Check label={t('policies.anonymous')} checked={anonymous} change={setAnon}/>
      <p className="muted">{t('policies.anonHint')}</p><ListInput label={t('policies.ip')} hint="policies.ipHint" value={ips} change={setIps}/></Group>
    <Group title={t('policies.outbound')}><ListInput label={t('policies.domains')} hint="policies.domainsHint" value={domains} change={setDomains}/></Group>
    <Notice {...task}/>{task.error==='CONFLICT'&&<div><button type="button" className="text-btn" onClick={()=>window.location.reload()}>{t('policies.reload')}</button></div>}
    <Buttons busy={task.busy}/>
  </form>;
}
function Guests() {
  const {t}=useText();
  const [query,setQuery]=useState('');
  const [person,setPerson]=useState<User>();
  const users=usePages<User>('/users'+(query?'?'+new URLSearchParams({q:query}):''));
  const options=users.items.filter(user=>!user.sysadmin&&!user.serviceAccount);
  if (person&&!options.some(user=>user.id===person.id)) options.unshift(person);
  const path=person?settingsPath+'/guests/'+person.id:null;
  const assignment=useResource<{projectId:string|null}>(path);
  return <section className="panel policy-panel"><h2>{t('policies.guestHeading')}</h2><p className="muted">{t('policies.guestHint')}</p>
    <div className="policy-grid"><Input type="search" label={t('policies.searchUser')} maxLength={120} value={query}
      onChange={event=>setQuery(event.currentTarget.value)}/>
      <Field label={t('policies.user')}><select value={person?.id??''} onChange={event=>{
        setPerson(options.find(person=>person.id===event.currentTarget.value));
      }}><option value="">{t('projects.chooseUser')}</option>
        {options.map(user=><option key={user.id} value={user.id}>{user.id===person?.id?user.name:t('policies.personOption',{name:user.name,email:user.email})}</option>)}</select></Field>
    </div>
    {person&&<small className="policy-identity" dir="ltr">{person.email}</small>}
    {users.loaded&&query&&!options.length&&<p className="muted">{t('projects.noPeople')}</p>}
    {users.hasMore&&<div><button type="button" className="text-btn" disabled={users.busy} onClick={users.more}>{t('workspace.more')}</button></div>}
    <Notice error={users.error??assignment.error}/>
    {path&&(assignment.data?<Assignment key={path} path={path} initial={assignment.data.projectId}/>:!assignment.error&&<Loading/>)}
  </section>;
}
function Assignment({path,initial}:{path:string;initial:string|null}) {
  const {t}=useText();
  const task=useTask();
  const [project,select]=useState(initial??'');
  return <form className="policy-form" onSubmit={event=>{
    event.preventDefault();void task.run(async()=>{await command(path,'PUT',{projectId:project||null});},'workspace.saved');
  }}><DirectoryOptions label={t('policies.guestProject')} value={project} change={select} blank={t('policies.noLimit')}/>
    <Notice {...task}/><Buttons busy={task.busy}/>
  </form>;
}
