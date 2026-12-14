import {useState} from 'react';
import {
  directoryGlobalGrantPatchSchema, directoryProductPolicySchema, type DirectoryGlobalGrant,
} from '@taskcup/shared';
import {send} from '../../client';
import {useText, type MessageKey} from '../../i18n';
import {Loading, Notice} from '../../ui/components';
import {useResource, useTask} from '../../ui/hooks';
import {DirectoryPicker} from './DirectoryPickers';
import {adminPath} from './controls';

const grants: Partial<Record<DirectoryGlobalGrant['action'], MessageKey>> = {
  'permission-directory.people.browse': 'permissions.browseUsers',
  'permission-directory.shared.create': 'permissions.createShared',
  'permission-directory.users.admin': 'permissions.userAccessAdmin',
  'permission-directory.product.admin': 'permissions.productAdmin',
};

type ProductAccess = {required: boolean};

export function GlobalGrants() {
  const {t} = useText();
  const endpoint = adminPath + '/global-grants';
  const resource = useResource<{items: DirectoryGlobalGrant[]}>(endpoint);
  return <section className="perm-box">
    <h2>{t('permissions.globalGrants')}</h2>
    <p className="perm-muted">{t('permissions.globalGrantsHelp')}</p>
    <Notice error={resource.error} />
    {!resource.data && !resource.error && <Loading />}
    <div className="directory-global-grants">
      {resource.data?.items.map(grant => {
        const label = grants[grant.action];
        return label && <GrantEditor key={grant.action} grant={grant} endpoint={endpoint} label={label} />;
      })}
    </div>
  </section>;
}

function GrantEditor({grant, endpoint, label}: {grant: DirectoryGlobalGrant; endpoint: string; label: MessageKey}) {
  const {t, number} = useText();
  const task = useTask();
  const [open, setOpen] = useState(false);
  const [selected, select] = useState(grant.groups);
  const [allUsers, setAllUsers] = useState(grant.allUsers);
  const [saved, setSaved] = useState(grant);
  const groupIds = selected.map(({id}) => id);
  const changed = allUsers !== saved.allUsers || groupIds.length !== saved.groupIds.length ||
    groupIds.some(id => !saved.groupIds.includes(id));
  return <details className="directory-grant" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>
      <span>{t(label)}</span>
      <small className="muted">{saved.allUsers ? t('permissions.allAccounts') :
        t('permissions.grantGroups', {count: number(saved.groupIds.length)})}</small>
    </summary>
    {open && <form className="stack" onSubmit={event => {
      event.preventDefault();
      void task.run(async () => {
        const value = await send<DirectoryGlobalGrant>(endpoint + '/' + grant.action, 'PUT', directoryGlobalGrantPatchSchema,
          {allUsers, groupIds});
        setSaved(value);
      }, 'workspace.saved');
    }}>
      {grant.action !== 'permission-directory.users.admin' && grant.action !== 'permission-directory.product.admin' &&
        <label className="directory-check">
          <input type="checkbox" checked={allUsers} onChange={event => setAllUsers(event.target.checked)} />
          {t('permissions.allAccounts')}
        </label>}
      <DirectoryPicker path={adminPath + '/groups'} label={t('permissions.groups')} selected={selected} change={select} />
      <Notice {...task} />
      <button className="btn directory-form-submit" disabled={task.busy || !changed}>{t('workspace.save')}</button>
    </form>}
  </details>;
}

export function ProductAccessPolicy() {
  const {t} = useText();
  const endpoint = adminPath + '/product-access';
  const resource = useResource<ProductAccess>(endpoint);
  const task = useTask();
  return <section className="perm-box">
    <h2>{t('permissions.productAccess')}</h2>
    <p className="perm-muted">{t('permissions.productAccessHelp')}</p>
    <Notice error={resource.error} />
    {!resource.data && !resource.error && <Loading />}
    {resource.data && <form className="stack" onSubmit={event => {
      event.preventDefault();
      const required = new FormData(event.currentTarget).has('required');
      void task.run(async () => {
        await send(endpoint, 'PATCH', directoryProductPolicySchema, {required});
        resource.refresh();
      }, 'workspace.saved');
    }}>
      <label className="directory-check">
        <input name="required" type="checkbox" defaultChecked={resource.data.required} />
        {t('permissions.requireProductGroup')}
      </label>
      <Notice {...task} />
      <button className="btn primary directory-form-submit" disabled={task.busy}>{t('workspace.save')}</button>
    </form>}
  </section>;
}
