import { useState } from 'react';
import {
  directoryCreateSchema, directoryDelegationPatchSchema, directoryGroupPatchSchema,
  type DirectoryGroup, type DirectoryEntry,
} from '@taskcup/shared';
import { command, send } from '../../client';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Input, Loading, Notice, Title } from '../../ui/components';
import { usePages, useResource, useTask } from '../../ui/hooks';
import { adminPath, PickEntry, type Named } from './controls';
import { DirectoryPicker } from './DirectoryPickers';
import { GlobalGrants, ProductAccessPolicy } from './GlobalGrants';
import { AdminLayout } from './Schemes';

type Category = 'groups' | 'roles' | 'globalGrants' | 'productAccess';
type Administrators = {userIds: string[]; users: DirectoryEntry[]};

export function Directory() {
  const {t} = useText();
  const {user} = useSession();
  const actions = user?.actions ?? [];
  const full = actions.includes('permission-directory.admin');
  const roles = actions.includes('permissions.admin');
  const groups = actions.includes('permission-directory.groups.delegate');
  const categories: Category[] = full ? ['groups', 'roles', 'globalGrants', 'productAccess'] :
    [...(groups ? ['groups' as const] : []), ...(roles ? ['roles' as const] : [])];
  if (!categories.length) return <Notice error="FORBIDDEN" />;
  if (!roles)
    return <><Title title={t('permissions.directory')} /><DirectoryContents categories={categories} full={full} /></>;
  return (
    <AdminLayout>
      <DirectoryContents categories={categories} full={full} />
    </AdminLayout>
  );
}
function DirectoryContents({categories, full}: {categories: Category[]; full: boolean}) {
  const { t } = useText();
  const [kind, choose] = useState<Category>(categories[0]!);
  return (
    <>
      {categories.length > 1 && <div className="perm-switch">
        {categories.map(k => (
          <button type="button" key={k} aria-pressed={kind === k} onClick={() => choose(k)}>
            {t(`permissions.${k}`)}
          </button>
        ))}
      </div>}
      {kind === 'globalGrants' ? <GlobalGrants /> : kind === 'productAccess' ? <ProductAccessPolicy /> :
        <DirectoryList key={kind} kind={kind} managed={full || kind === 'roles'} />}
    </>
  );
}
function DirectoryList({kind, managed}: {kind: 'groups' | 'roles'; managed: boolean}) {
  const { t } = useText();
  const path = adminPath + '/' + kind;
  const [name, setName] = useState(''),
    [query, search] = useState(''),
    [version, refresh] = useState(0);
  const [active, setActive] = useState<Named>();
  const list = usePages<Named>((managed ? path : adminPath + '/delegated-groups') +
    '?' + new URLSearchParams({ q: query }), version);
  const task = useTask();
  const selected = active ?? list.items[0];
  function update(item?: Named) {
    setActive(item);
    search('');
    refresh(value => value + 1);
  }
  return (
    <div className="perm-columns">
      <section className="perm-box">
        <h2>{t(kind === 'groups' ? 'permissions.groups' : 'permissions.roles')}</h2>
        {managed && <form
          className="perm-line"
          onSubmit={(e) => {
            e.preventDefault();
            void task.run(async () => {
              const created = await send<Named>(path, 'POST', directoryCreateSchema, {name});
              setName('');
              update(created);
            }, 'workspace.saved');
          }}
        >
          <Input
            required
            label={t('permissions.name')}
            value={name}
            maxLength={120}
            onChange={(e) => setName(e.target.value)}
          />
          <button className="btn primary" disabled={task.busy || !name.trim()}>
            {t('permissions.create')}
          </button>
        </form>}
        <Notice {...task} />
        <Input
          type="search"
          maxLength={120}
          label={t('permissions.search')}
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        <ul className="perm-records">
          {list.items.map((item) => (
            <li key={item.id}>
              <button type="button" className="perm-row-link" aria-pressed={item.id === selected?.id}
                onClick={() => setActive(item)}>
                {kind === 'roles' ? roleLabel(item) ?? item.name : item.name}
              </button>
            </li>
          ))}
        </ul>
        {!list.loaded && !list.error && <Loading />}
        {list.loaded && !list.items.length && (
          <p className="perm-muted">
            {t(kind === 'groups' && !query ? 'permissions.noGroups' : 'permissions.noResults')}
          </p>
        )}
        {list.hasMore && (
          <button className="text-btn" onClick={list.more}>
            {t('workspace.more')}
          </button>
        )}
        <Notice error={list.error} />
      </section>
      {selected && (kind === 'groups' ?
        <GroupDetails key={selected.id} group={selected} managed={managed} changed={update} /> :
        <RoleDetails key={selected.id} role={selected} changed={update} />)}
    </div>
  );

  function roleLabel(item: Named) {
    if (item.id === 'admin') return t('permissions.defaultAdmin');
    if (item.id === 'member') return t('permissions.defaultMember');
    if (item.id === 'viewer') return t('permissions.defaultViewer');
  }
}

function GroupDetails({group, managed, changed}: {
  group: Named; managed: boolean; changed: (item?: Named) => void;
}) {
  const path = adminPath + '/groups/' + group.id;
  const detail = useResource<DirectoryGroup>(managed ? path : null);
  return <div className="stack">
    {managed && <>
      <Notice error={detail.error} />
      {!detail.data && !detail.error && <Loading />}
      {detail.data && <EntryEditor item={detail.data} group={detail.data} endpoint={path} changed={item => {
        changed(item);
        if (item) detail.refresh();
      }} />}
      {detail.data && !detail.data.managed &&
        <GroupAdministrators endpoint={path + '/administrators'} candidates={path + '/candidates'} />}
    </>}
    <section className="perm-box">
      {!managed && <h2>{group.name}</h2>}
      <GroupMembers group={group} editable={!managed || !!detail.data && !detail.data.managed} />
    </section>
  </div>;
}

function RoleDetails({role, changed}: {role: Named; changed: (item?: Named) => void}) {
  const {t} = useText();
  if (['admin', 'member', 'viewer'].includes(role.id)) {
    const label = role.id === 'admin' ? 'permissions.defaultAdmin' : role.id === 'member' ? 'permissions.defaultMember' : 'permissions.defaultViewer';
    return <section className="perm-box">
      <h2>{t(label)}</h2>
      <p className="perm-muted">{t('permissions.builtInRole')}</p>
    </section>;
  }
  return <EntryEditor item={role} endpoint={adminPath + '/roles/' + role.id} changed={changed} />;
}

function EntryEditor({item, group, endpoint, changed}: {
  item: Named; group?: DirectoryGroup; endpoint: string; changed: (item?: Named) => void;
}) {
  const {t} = useText();
  const task = useTask();
  return <form className="perm-box stack" onSubmit={event => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    void task.run(async () => {
      changed(await send<Named>(endpoint, 'PATCH', group ? directoryGroupPatchSchema : directoryCreateSchema,
        {
          ...(!group?.managed && {name: values.get('name')}),
          ...(group && {productAccess: values.has('productAccess')}),
          ...(group && !group.managed && {defaultAccess: values.has('defaultAccess')}),
        }));
    }, 'workspace.saved');
  }}>
    <h2>{item.name}</h2>
    {group?.managed
      ? <p className="perm-muted">{t('directory-sync.readOnly')}</p>
      : <Input label={t('permissions.name')} name="name" defaultValue={item.name} maxLength={120} required />}
    {group && <>
      <label className="directory-check">
        <input type="checkbox" name="productAccess" defaultChecked={group.productAccess} />
        {t('permissions.groupProductAccess')}
      </label>
      {!group.managed && <>
        <label className="directory-check">
          <input type="checkbox" name="defaultAccess" defaultChecked={group.defaultAccess} />
          {t('permissions.defaultGroup')}
        </label>
        <small className="perm-muted">{t('permissions.defaultGroupHelp')}</small>
      </>}
    </>}
    <Notice {...task} />
    <div className="button-row">
      <button className="btn primary" disabled={task.busy}>{t('workspace.save')}</button>
      {!group?.managed && <button className="text-btn" type="button" disabled={task.busy || group?.defaultAccess} onClick={() => {
        if (window.confirm(t(group ? 'permissions.deleteGroupConfirm' : 'permissions.deleteRoleConfirm', {name: item.name})))
          void task.run(async () => {
            await command(endpoint, 'DELETE');
            changed();
          });
      }}>{t('permissions.remove')}</button>}
    </div>
  </form>;
}

function GroupAdministrators({endpoint, candidates}: {endpoint: string; candidates: string}) {
  const {t} = useText();
  const current = useResource<Administrators>(endpoint);
  const task = useTask();
  const [draft, setDraft] = useState<Named[]>();
  const selected = draft ?? current.data?.users ?? [];
  const userIds = selected.map(({id}) => id);
  return <section className="perm-box">
    <h3>{t('permissions.groupAdministrators')}</h3>
    <p className="perm-muted">{t('permissions.groupAdministratorsHelp')}</p>
    <Notice error={current.error} />
    {!current.data && !current.error && <Loading />}
    {current.data && <form className="stack" onSubmit={event => {
      event.preventDefault();
      void task.run(async () => {
        await send<Administrators>(endpoint, 'PUT', directoryDelegationPatchSchema, {userIds});
        setDraft(undefined);
        current.refresh();
      }, 'workspace.saved');
    }}>
      <DirectoryPicker path={candidates} label={t('permissions.user')} selected={selected} change={setDraft} />
      <Notice {...task} />
      <button className="btn directory-form-submit" disabled={task.busy || !draft}>{t('workspace.save')}</button>
    </form>}
  </section>;
}

function GroupMembers({group, editable}: {group: Named; editable:boolean}) {
  const { t } = useText();
  const actions = useSession().user?.actions ?? [];
  const canBrowse = actions.includes('permission-directory.admin') || actions.includes('permission-directory.people.browse');
  const path = adminPath + '/groups/' + group.id + '/members';
  const [user, setUser] = useState<Named>(),
    [version, refresh] = useState(0);
  const task = useTask(),
    list = usePages<Named>(path, version);
  function update(id: string, method: string) {
    void task.run(async () => {
      await command(path + '/' + id, method);
      setUser(undefined);
      refresh((n) => n + 1);
    }, 'workspace.saved');
  }
  return (
    <>
      <h3>{t('permissions.members')}</h3>
      {editable && (canBrowse ? <>
        <PickEntry
          path={adminPath + '/groups/' + group.id + '/candidates'}
          label={t('permissions.user')}
          value={user?.id ?? ''}
          initial={user}
          onChange={setUser}
        />
        <button
          className="btn"
          disabled={!user?.id || task.busy}
          onClick={() => user && update(user.id, 'PUT')}
        >
          {t('permissions.add')}
        </button>
      </> : <p className="perm-muted">{t('permissions.groupCandidatesForbidden')}</p>)}
      <Notice {...task} />
      <ul className="perm-records">
        {list.items.map((item) => (
          <li key={item.id}>
            {item.name}
            {editable && <button className="text-btn" disabled={task.busy} onClick={() => update(item.id, 'DELETE')}>
              {t('permissions.remove')}
            </button>}
          </li>
        ))}
      </ul>
      {list.loaded && !list.items.length && <p className="perm-muted">{t('permissions.noMembers')}</p>}
      {list.hasMore && (
        <button className="text-btn" onClick={list.more}>
          {t('workspace.more')}
        </button>
      )}
      <Notice error={list.error} />
    </>
  );
}
