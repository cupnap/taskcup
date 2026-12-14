import {useState} from 'react';
import {pushPolicySchema,type PushPolicy} from '@taskcup/shared';
import {send} from '../../client';
import type {WebFeature} from '../../feature';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Field,Input,Loading,Notice,Title} from '../../ui/components';
import {useResource,useTask} from '../../ui/hooks';
import './style.css';

const path = '/admin/push';
const secondsPerHour = 3600;
const hoursPerWeek = 7*24;

function durationInHours(seconds:number) {
  // Four decimal places round-trip every whole second supported by the API.
  return String(Number((seconds/secondsPerHour).toFixed(4)));
}

function durationInSeconds(hours:string) {
  return Math.round(Number(hours)*secondsPerHour);
}

function PolicyForm({initial,reload}:{initial:PushPolicy;reload:()=>void}) {
  const {t} = useText();
  const [policy,setPolicy] = useState(initial);
  const [ttl,setTtl] = useState(durationInHours(initial.ttlSeconds));
  const [age,setAge] = useState(durationInHours(initial.maxAgeSeconds));
  const [hosts,setHosts] = useState(initial.additionalHosts.join('\n'));
  const [invalid,setInvalid] = useState(false);
  const task = useTask();
  const changed = durationInSeconds(ttl)!==policy.ttlSeconds || durationInSeconds(age)!==policy.maxAgeSeconds ||
    hosts!==policy.additionalHosts.join('\n');

  return <form className="panel push-policy" aria-label={t('push.adminTitle')} onSubmit={event => {
    event.preventDefault();
    if (!changed || task.busy) return;
    const parsed = pushPolicySchema.safeParse({
      version:policy.version,ttlSeconds:durationInSeconds(ttl),maxAgeSeconds:durationInSeconds(age),
      additionalHosts:hosts.split('\n').map(host => host.trim()).filter(Boolean),
    });
    setInvalid(!parsed.success);
    if (!parsed.success) return;
    void task.run(async () => {
      const saved = await send<PushPolicy>(path,'PATCH',pushPolicySchema,parsed.data);
      setPolicy(saved);
      setTtl(durationInHours(saved.ttlSeconds));
      setAge(durationInHours(saved.maxAgeSeconds));
      setHosts(saved.additionalHosts.join('\n'));
    },'workspace.saved');
  }}>
    <fieldset disabled={task.busy} className="push-policy-fields">
      <Input label={t('push.ttl')} hint="push.ttlHint" type="number" min={0} max={hoursPerWeek} step="any" required
        value={ttl} onChange={event => {setTtl(event.target.value);setInvalid(false);}}/>
      <Input label={t('push.maxAge')} hint="push.maxAgeHint" type="number" min={0} max={hoursPerWeek} step="any" required
        value={age} onChange={event => {setAge(event.target.value);setInvalid(false);}}/>
      <Field label={t('push.hosts')} hint="push.hostsHint">
        <textarea rows={3} value={hosts} spellCheck={false} autoCapitalize="none"
          onChange={event => {setHosts(event.target.value);setInvalid(false);}}/>
      </Field>
    </fieldset>
    {invalid ? <p role="alert" className="notice error">{t('push.invalid')}</p> : <Notice {...task}/>}
    <div className="push-policy-actions">
      <button type="submit" className="btn primary" disabled={!changed || task.busy}>{t('workspace.save')}</button>
      {task.error==='CONFLICT' && <button type="button" className="btn" onClick={reload}>{t('admin-settings.outdated')}</button>}
    </div>
  </form>;
}

function AdminPush() {
  const {t} = useText();
  const {user} = useSession();
  const allowed = !!user?.actions?.includes('push.admin');
  const resource = useResource<PushPolicy>(allowed ? path : null);
  return <>
    <Title title={t('push.adminTitle')}/>
    {!allowed ? <Notice error="FORBIDDEN"/> : resource.error ? <section className="panel push-policy">
      <Notice error={resource.error}/>
      <button type="button" className="btn" onClick={resource.refresh}>{t('workspace.retry')}</button>
    </section> : resource.data ? <PolicyForm key={resource.data.version} initial={resource.data} reload={resource.refresh}/> : <Loading/>}
  </>;
}

export default {
  pages:[{path:'admin/push',element:<AdminPush/>}],
  navigation:[{to:path,label:'push.adminTitle',icon:'phone',order:42.5,permission:'push.admin',group:'integrations'}],
} satisfies WebFeature;
