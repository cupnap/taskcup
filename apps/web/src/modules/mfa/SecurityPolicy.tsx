import {useState} from 'react';
import {Link} from 'react-router-dom';
import {securityPolicySchema, type DirectoryEntry, type SecurityPolicy} from '@taskcup/shared';
import {send} from '../../client';
import {hasAction} from '../../feature';
import {useText, type MessageKey} from '../../i18n';
import {useSession} from '../../session';
import {Field, Input, Loading, Notice, Title} from '../../ui/components';
import {usePages, useResource, useTask} from '../../ui/hooks';

const endpoint = '/admin/security';
type PolicyNumber = {[K in keyof SecurityPolicy]: SecurityPolicy[K] extends number ? K : never}[keyof SecurityPolicy];
const passwordFields = ['passwordMinLength', 'passwordHistory', 'passwordMaxAgeDays'] as const;
const sessionFields = ['sessionHours', 'idleMinutes', 'rememberDays', 'adminReauthMinutes', 'captchaAfter'] as const;
const scores = ['mfa.noMinimumScore', 'mfa.scoreWeak', 'mfa.scoreFair', 'mfa.scoreStrong', 'mfa.scoreVeryStrong'] as const;

export function SecurityPolicyPage() {
  const {t} = useText();
  const {user} = useSession();
  const allowed = hasAction('mfa.policy.manage', user?.actions);
  const policy = useResource<SecurityPolicy>(allowed ? endpoint : null);
  return <>
    <Title title={t('mfa.policy')} />
    {!allowed ? <Notice error="FORBIDDEN" /> : <>
      <Notice error={policy.error} />
      {!policy.data && !policy.error && <Loading />}
      {policy.data && <PolicyForm policy={policy.data} />}
    </>}
  </>;
}

function PolicyForm({policy}: {policy: SecurityPolicy}) {
  const {t} = useText();
  const task = useTask();
  const [groups, setGroups] = useState(policy.requireMfaGroupIds);
  function field(key: PolicyNumber) {
    const schema = securityPolicySchema.shape[key];
    return <Input key={key} name={key} label={t(`mfa.${key}`)} type="number" defaultValue={policy[key]}
      min={schema.minValue ?? undefined} max={schema.maxValue ?? undefined} required
      hint={schema.minValue === 0 ? 'mfa.zeroOff' : undefined} />;
  }
  return <form className="security-policy stack" onSubmit={event => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const fields = [...passwordFields, ...sessionFields, 'passwordMinScore'];
    const numbers = Object.fromEntries(fields.map(key => [key, Number(data.get(key))]));
    void task.run(async () => {
      const saved = await send<SecurityPolicy>(endpoint, 'PUT', securityPolicySchema, {
        ...numbers, requireMfaGroupIds:groups, tokenVerification:data.has('tokenVerification'),
      });
      setGroups(saved.requireMfaGroupIds);
    }, 'workspace.saved');
  }}>
    <div className="security-policy-columns">
      <section className="panel stack" aria-labelledby="policy-passwords">
        <h2 id="policy-passwords">{t('mfa.passwordPolicy')}</h2>
        {field('passwordMinLength')}
        <Field label={t('mfa.passwordMinScore')}>
          <select name="passwordMinScore" defaultValue={policy.passwordMinScore}>
            {scores.map((label, score) => <option value={score} key={label}>{t(label)}</option>)}
          </select>
        </Field>
        {field('passwordHistory')}
        {field('passwordMaxAgeDays')}
      </section>
      <section className="panel stack" aria-labelledby="policy-sessions">
        <h2 id="policy-sessions">{t('mfa.sessionPolicy')}</h2>
        {sessionFields.map(field)}
        <label className="security-check">
          <input type="checkbox" name="tokenVerification" defaultChecked={policy.tokenVerification} />
          {t('mfa.tokenVerification')}
        </label>
      </section>
    </div>
    <GroupRequirements selected={groups} change={setGroups} />
    <Notice {...task} />
    <div className="button-row"><button className="btn primary" disabled={task.busy}>{t('workspace.save')}</button></div>
  </form>;
}

function GroupRequirements({selected, change}: {selected: readonly string[]; change: (groups: string[]) => void}) {
  const {t, number} = useText();
  const [query, search] = useState('');
  const list = usePages<DirectoryEntry>('/permissions/directory/groups' + (query ? '?' + new URLSearchParams({q:query}) : ''));
  const emptyMsg: MessageKey = query ? 'mfa.groupsNoResults' : 'mfa.groupsNone';
  return <section className="panel stack" aria-labelledby="policy-groups">
    <div className="security-section-title">
      <h2 id="policy-groups">{t('mfa.requiredGroups')}</h2>
      <p className="muted">{t('mfa.groupsHelp')}</p>
    </div>
    <Input label={t('mfa.groupSearch')} type="search" maxLength={120} value={query}
      onChange={event => search(event.target.value)} />
    <Notice error={list.error} />
    {!list.loaded && !list.error && <Loading />}
    {list.loaded && !list.items.length && <p className="muted">{t(emptyMsg)}</p>}
    {list.items.length > 0 && <ul className="security-group-list">
      {list.items.map(group => {
        const checked = selected.includes(group.id);
        const next = checked ? selected.filter(id => id !== group.id) : [...selected, group.id];
        return <li key={group.id}><label className="security-check">
          <input type="checkbox" checked={checked} disabled={!checked && !securityPolicySchema.shape.requireMfaGroupIds.safeParse(next).success}
            onChange={() => change(next)} />{group.name}
        </label></li>;
      })}
    </ul>}
    <div className="button-row">
      <span className="muted" aria-live="polite">{t('mfa.selectedGroups', {count:number(selected.length)})}</span>
      {list.hasMore && <button className="text-btn" type="button" disabled={list.busy} onClick={list.more}>{t('workspace.more')}</button>}
      <Link to="/admin/permissions/directory">{t('mfa.groupDirectory')}</Link>
    </div>
  </section>;
}
