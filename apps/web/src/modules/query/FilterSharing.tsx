import {useEffect, useRef, useState} from 'react';
import type {Page, QueryFilterPermission} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field, Input, Notice} from '../../ui/components';
import {usePages, useResource} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {useDelayed} from '../issues/api';
import {More} from '../issues/common';

export type NamedTarget = {id: string; name: string};
const peoplePath = '/query/filter-people';
const projectPath = '/projects';
const groupPath = '/query/groups';
const rolesPath = (projectId: string) => '/query/filter-roles?' + new URLSearchParams({projectId});
const kinds = ['user', 'group', 'project', 'role', 'all', 'public'] as const;
type Kind = (typeof kinds)[number];
type Access = QueryFilterPermission['access'];

function targetKey(grant: QueryFilterPermission) {
  if (grant.kind === 'role') return grant.kind + ':' + grant.projectId + ':' + grant.roleId;
  return 'id' in grant ? grant.kind + ':' + grant.id : grant.kind;
}

export function TargetPicker({path, label, value, change, searchable = false, initialFocus = false}: {
  path: string;
  label: string;
  value?: NamedTarget;
  change: (value: NamedTarget | undefined) => void;
  searchable?: boolean;
  initialFocus?: boolean;
}) {
  const {t} = useText();
  const [prefix, setPrefix] = useState('');
  const search = useDelayed(prefix.trim(), 160);
  const list = usePages<NamedTarget>(search === prefix.trim()
    ? path + (search ? (path.includes('?') ? '&' : '?') + new URLSearchParams({q: search}) : '') : null);
  const items = value && !list.items.some(({id}) => id === value.id) ? [value, ...list.items] : list.items;
  return (
    <div className="query-target-picker">
      {searchable && <Input label={t('query.findTarget', {name: label})} value={prefix} maxLength={120} type="search"
        data-initial-focus={initialFocus || undefined} onChange={event => setPrefix(event.target.value)}
        onKeyDown={event => {if (event.key === 'Enter') event.preventDefault();}} />}
      <Field label={label}>
        <select value={value?.id ?? ''} onChange={event => change(items.find(({id}) => id === event.target.value))}>
          <option value="">{t('query.select')}</option>
          {items.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </Field>
      {list.hasMore && <More busy={list.busy} more={list.more} />}
      <Notice error={list.error} />
    </div>
  );
}

function AccessLevel({grant, access, change}: {grant?: QueryFilterPermission; access: Access; change: (access: Access) => void}) {
  const {t} = useText();
  return (
    <Field label={t('query.accessLevel')}>
      <select value={access} onChange={event => change(event.target.value === 'edit' ? 'edit' : 'view')}>
        <option value="view">{t('query.accessView')}</option>
        {grant?.kind !== 'public' && <option value="edit">{t('query.accessEdit')}</option>}
      </select>
    </Field>
  );
}

function PermissionName({grant, name}: {grant: QueryFilterPermission; name: string | undefined}) {
  const {t} = useText();
  const person = useResource<{items: NamedTarget[]}>(
    !name && grant.kind === 'user' ? peoplePath + '?' + new URLSearchParams({id: grant.id}) : null,
  );
  const project = useResource<NamedTarget>(
    !name && (grant.kind === 'project' || grant.kind === 'role')
      ? projectPath + '/' + (grant.kind === 'role' ? grant.projectId : grant.id) : null,
  );
  const groups = useResource<Page<NamedTarget>>(!name && grant.kind === 'group' ? groupPath + '?limit=100' : null);
  const roles = useResource<Page<NamedTarget>>(!name && grant.kind === 'role' ? rolesPath(grant.projectId) + '&limit=100' : null);
  const label = t(grant.kind === 'all' ? 'query.allUsers' : `query.${grant.kind}`);
  const role = grant.kind === 'role' && roles.data?.items.find(({id}) => id === grant.roleId)?.name;
  const group = grant.kind === 'group' && groups.data?.items.find(({id}) => id === grant.id)?.name;
  const target = name || [
    person.data?.items[0]?.name, project.data?.name, group, role,
  ].filter(Boolean).join(' · ');
  return <span className="query-permission-name">
    <strong>{label}</strong>
    {'id' in grant || grant.kind === 'role' ? <small>{target || t('query.unavailableTarget')}</small> : null}
  </span>;
}

export function FilterSharing({grants, change}: {
  grants: QueryFilterPermission[];
  change: (grants: QueryFilterPermission[]) => void;
}) {
  const {t} = useText();
  const [kind, setKind] = useState<Kind>('user');
  const [level, setLevel] = useState<Access>('view');
  const [target, setTarget] = useState<NamedTarget>();
  const [role, setRole] = useState<NamedTarget>();
  const [names, setNames] = useState<Record<string, string>>({});
  const [adding, setAdding] = useState(false);
  const addControl = useRef<HTMLButtonElement>(null);
  const kindControl = useRef<HTMLSelectElement>(null);
  const returnFocus = useRef(false);
  useEffect(() => {
    if (adding) kindControl.current?.focus();
    else if (returnFocus.current) {
      returnFocus.current = false;
      addControl.current?.focus();
    }
  }, [adding]);
  let draft: QueryFilterPermission | undefined;
  if (kind === 'all') draft = {kind, access: level};
  else if (kind === 'public') draft = {kind, access: 'view'};
  else if (kind === 'role' && target && role) draft = {kind, projectId: target.id, roleId: role.id, access: level};
  else if (kind !== 'role' && target) draft = {kind, id: target.id, access: level};
  const identity = draft && targetKey(draft);
  const hasDraft = !!identity && grants.some(grant => targetKey(grant) === identity);
  function add() {
    if (!draft || !identity || hasDraft) return;
    setNames(current => ({
      ...current, [identity]: [target?.name, role?.name].filter(Boolean).join(' · '),
    }));
    change([...grants, draft]);
    setTarget(undefined);
    setRole(undefined);
    close();
  }
  function close() {
    returnFocus.current = true;
    setAdding(false);
  }
  return (
    <fieldset className="query-permissions">
      <legend>{t('query.extraPermissions')}</legend>
      {grants.length > 0 && <ul className="query-permission-list">
        {grants.map((grant, index) => {
          const key = targetKey(grant);
          return (
            <li key={key}>
              <PermissionName grant={grant} name={names[key]} />
              <AccessLevel grant={grant} access={grant.access}
                change={access => change(grants.map((item, i) => i === index && item.kind !== 'public' ? {...item, access} : item))} />
              <button type="button" className="icon-btn" aria-label={t('query.removePermission')}
                onClick={() => change(grants.filter((_, i) => i !== index))}><Icon name="close" /></button>
            </li>
          );
        })}
      </ul>}
      {grants.length < 50 && !adding && <button ref={addControl} type="button" className="btn" onClick={() => setAdding(true)}>
        <Icon name="plus" />{t('query.addPermission')}
      </button>}
      {adding && <div className="query-permission-add">
        <Field label={t('query.grantee')}>
          <select ref={kindControl} value={kind} onChange={event => {
            const next = kinds.find(item => item === event.target.value);
            if (!next) return;
            setKind(next);
            setTarget(undefined);
            setRole(undefined);
            setLevel('view');
          }}>
            {kinds.map(item => <option key={item} value={item}>{t(item === 'all' ? 'query.allUsers' : `query.${item}`)}</option>)}
          </select>
        </Field>
        {kind === 'user' && <TargetPicker key={kind} path={peoplePath} label={t('query.user')} value={target}
          change={setTarget} searchable />}
        {kind === 'group' && <TargetPicker key={kind} path={groupPath} label={t('query.group')} value={target} change={setTarget} />}
        {(kind === 'project' || kind === 'role') && <>
          <TargetPicker key={kind} path={projectPath} label={t('query.project')} value={target}
            change={value => {setTarget(value); setRole(undefined);}} />
          {kind === 'role' && target && <TargetPicker key={target.id} path={rolesPath(target.id)} label={t('query.role')}
            value={role} change={setRole} />}
        </>}
        {kind !== 'public' && <AccessLevel access={level} change={setLevel} />}
        {hasDraft && <p className="query-muted" role="status">{t('query.permissionExists')}</p>}
        <div className="query-save-actions">
          <button type="button" className="text-btn" onClick={close}>{t('workspace.cancel')}</button>
          <button type="button" className="btn" disabled={!draft || hasDraft} onClick={add}>{t('query.applyPermission')}</button>
        </div>
      </div>}
    </fieldset>
  );
}
