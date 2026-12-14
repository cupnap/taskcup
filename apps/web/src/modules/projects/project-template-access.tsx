import {useState} from 'react';
import type {ProjectTemplateAccess} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field} from '../../ui/components';
import {Icon} from '../../ui/icon';
import {adminPath,usePrincipalLabel} from '../permissions/controls';
import {TargetPicker,type NamedTarget} from '../query/FilterSharing';

const kinds = {user:'userIds',group:'groupIds'} as const;

export function ProjectTemplateAccess({access, change}: {access:ProjectTemplateAccess; change:(access:ProjectTemplateAccess) => void}) {
  const {t} = useText();
  return <>
    <Field label={t('projects.templateAccess')}>
      <select value={access ? 'restricted' : 'all'} onChange={event => {
        const restrict = event.currentTarget.value === 'restricted';
        change(restrict ? {userIds:[],groupIds:[]} : null);
      }}>
        <option value="all">{t('projects.templateAccessAll')}</option>
        <option value="restricted">{t('projects.templateAccessRestricted')}</option>
      </select>
    </Field>
    {access && <AllowedSubjects access={access} change={change} />}
  </>;
}

function AllowedSubjects({access,change}: {access:NonNullable<ProjectTemplateAccess>; change:(access:ProjectTemplateAccess) => void}) {
  const {t} = useText();
  const principal = usePrincipalLabel(adminPath);
  const [kind,setKind] = useState<keyof typeof kinds>('user');
  const [target,setTarget] = useState<NamedTarget>();
  const [names,setNames] = useState<Record<string,string>>({});
  const label = (kind:keyof typeof kinds, id:string) => names[kind + ':' + id] ?? principal(kind + ':' + id);
  const existing = Object.entries(kinds).flatMap(([kind, field]) => access[field].map(id => ({id,field,kind:kind as keyof typeof kinds})));
  const selected = kinds[kind];
  return <fieldset className="project-template-access stack">
    <legend>{t('projects.templateSubjects')}</legend>
    {!existing.length ? <p className="muted">{t('projects.templateAdminsOnly')}</p> : <ul className="project-template-subjects">
      {existing.map(({id,field,kind}) => <li key={kind + ':' + id}>
        <span>{label(kind,id)}</span>
        <button className="icon-btn" type="button" aria-label={t('projects.templateRemoveAccess',{name:label(kind,id)})}
          onClick={() => change({...access,[field]:access[field].filter(value => value !== id)})}><Icon name="close" /></button>
      </li>)}
    </ul>}
    <Field label={t('projects.templateSubjectType')}>
      <select value={kind} onChange={event => {
        setKind(event.currentTarget.value === 'group' ? 'group' : 'user');
        setTarget(undefined);
      }}>
        <option value="user">{t('projects.user')}</option><option value="group">{t('projects.templateGroup')}</option>
      </select>
    </Field>
    <TargetPicker key={kind} path={adminPath + (kind === 'user' ? '/users' : '/groups')} label={t(kind === 'user' ? 'projects.user' : 'projects.templateGroup')}
      value={target} change={setTarget} searchable />
    <div><button className="btn" type="button" disabled={!target || access[selected].length >= 100 || access[selected].includes(target.id)} onClick={() => {
      if (!target) return;
      setNames(previous => ({...previous,[kind + ':' + target.id]:target.name}));
      change({...access,[selected]:[...access[selected],target.id]});
      setTarget(undefined);
    }}>{t('projects.templateAddAccess')}</button></div>
  </fieldset>;
}
