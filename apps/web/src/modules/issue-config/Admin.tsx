import { useRef, useState, type ReactNode } from 'react';
import type { IssueConfigEntry, IssueConfigKind, IssueConfigScheme } from '@taskcup/shared';
import { command } from '../../client';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Badge, Field, Loading, Notice, Title } from '../../ui/components';
import { usePages, useResource, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { catalogPath, CatalogIcon, DefaultBadge, Dialog, isScheme, IssueUsageCount, type CatalogueUsage, type Member, memberKind } from './controls';
import { CatalogEditor } from './editors';
import { MigrationProgress, useMigrationLocation } from './Migration';

type MigrationRef = {migrationId: string};

export function AdminCatalog({kind}: {kind: IssueConfigKind}) {
  const {user} = useSession();
  if (!user?.actions?.includes('issue-config.manage')) return <Notice error="FORBIDDEN" />;
  return <Catalog key={kind} kind={kind} />;
}

function Catalog({kind}: {kind: IssueConfigKind}) {
  const {t} = useText();
  const [version, revise] = useState(0);
  const [editor, edit] = useState<IssueConfigEntry | 'new'>();
  const [deleting, remove] = useState<IssueConfigEntry>();
  const [success, setSuccess] = useState<'workspace.saved' | 'issue-config.deleted'>();
  const add = useRef<HTMLButtonElement>(null);
  const path = catalogPath + '/' + kind;
  const result = usePages<IssueConfigEntry>(path, version);
  const members = usePages<Member>(isScheme(kind) ? catalogPath + '/' + memberKind(kind) : null, version);
  const positions = kind === 'types' || kind === 'priorities' || kind === 'resolutions';
  const refresh = () => revise(old => old + 1);
  const {migrationId, track} = useMigrationLocation();
  function finished(message: typeof success, nextMigration?: string) {
    edit(undefined);
    remove(undefined);
    if (nextMigration) track(nextMigration);
    setSuccess(nextMigration ? undefined : message);
    refresh();
    requestAnimationFrame(() => add.current?.focus());
  }

  return <section className="issue-config-screen">
    <Title title={t(`issue-config.${kind}`)}>
      <button type="button" className="btn primary" ref={add} onClick={() => {setSuccess(undefined); edit('new');}}>
        <Icon name="plus" />{t('issue-config.add')}
      </button>
    </Title>
    <p className="issue-config-intro muted">{t(`issue-config.intro.${kind}`)}</p>
    <Notice error={result.error} success={success} />
    {migrationId && <MigrationProgress key={migrationId} id={migrationId} dismiss={() => {track(); add.current?.focus();}} />}
    {result.error && !result.loaded && <button type="button" className="text-btn" onClick={refresh}>{t('workspace.retry')}</button>}
    {!result.loaded && !result.error && <Loading />}
    {result.loaded && !result.items.length && <div className="panel issue-config-empty">
      <p className="muted">{t(`issue-config.empty.${kind}`)}</p>
    </div>}
    {result.items.length > 0 && <div className="table-panel issue-config-table-panel">
      <table className="issue-config-table" role="table">
        <thead>
          <tr role="row">
            {positions && <th scope="col" role="columnheader" className="issue-config-position">{t('issue-config.position')}</th>}
            <th scope="col" role="columnheader">{t('issue-config.name')}</th>
            {kind === 'types' && <th scope="col" role="columnheader">{t('issue-config.level')}</th>}
            {kind === 'priorities' && <th scope="col" role="columnheader">{t('issue-config.color')}</th>}
            {kind === 'link-types' && <>
              <th scope="col" role="columnheader">{t('issue-config.outward')}</th>
              <th scope="col" role="columnheader">{t('issue-config.inward')}</th>
            </>}
            {isScheme(kind) && <>
              <th scope="col" role="columnheader">{t('issue-config.members')}</th>
              <th scope="col" role="columnheader">{t('workspace.projects')}</th>
            </>}
            <th scope="col" role="columnheader" className="issue-config-actions-cell">{t('issue-config.actions')}</th>
          </tr>
        </thead>
        <tbody role="rowgroup">
          {result.items.map(item => <CatalogRow key={item.id} item={item} names={members.items} priorityScheme={kind === 'priority-schemes'}
            onEdit={() => {setSuccess(undefined); edit(item);}}
            onDelete={() => {setSuccess(undefined); remove(item);}} />)}
        </tbody>
      </table>
    </div>}
    {result.hasMore && <button type="button" className="text-btn" onClick={result.more} disabled={result.busy}>{t('workspace.more')}</button>}
    {editor && <CatalogEditor kind={kind} item={editor === 'new' ? undefined : editor}
      close={() => edit(undefined)} saved={id => finished('workspace.saved', id)} />}
    {deleting && <DeleteEntry kind={kind} item={deleting} path={path} close={() => remove(undefined)} done={id => finished('issue-config.deleted', id)} />}
  </section>;
}

function DataCell({label, className, children}: {label?: string; className?: string; children?: ReactNode}) {
  return <td role="cell" className={className}>
    {label && <span aria-hidden="true" className="issue-config-mobile-label">{label}</span>}
    <div>{children}</div>
  </td>;
}

function SchemeMembers({scheme, names, priority}: {scheme: IssueConfigScheme; names: Member[]; priority: boolean}) {
  const {t, number} = useText();
  const visibleIds = (priority ? names.filter(entry => scheme.memberIds.includes(entry.id)).map(entry => entry.id) : scheme.memberIds).slice(0, 5);
  const selected = visibleIds.flatMap(id => {
    const member = names.find(entry => entry.id === id);
    return member ? [member] : [];
  });
  const defaultName = names.find(entry => entry.id === scheme.defaultId)?.name;
  return <div className="issue-config-scheme-summary">
    <strong>{t('issue-config.count', {count: number(scheme.memberIds.length)})}</strong>
    {selected.length > 0 && <small>{selected.map(member => member.name).join(', ')}</small>}
    {defaultName && <small>{t('issue-config.schemeDefaultName', {name: defaultName})}</small>}
  </div>;
}

function CatalogRow({item, names, priorityScheme, onEdit, onDelete}: {
  item: IssueConfigEntry; names: Member[]; priorityScheme: boolean; onEdit: () => void; onDelete: () => void;
}) {
  const {t, number} = useText();
  const scheme = 'memberIds' in item ? item : undefined;
  const protectedEntry = (scheme?.projectCount ?? 0) > 0;
  const type = 'level' in item ? item : undefined;
  const icon = 'icon' in item ? item.icon : null;
  return <tr role="row">
    {'position' in item && <DataCell label={t('issue-config.position')} className="issue-config-position">
      {number(item.position)}
    </DataCell>}
    <DataCell className="issue-config-name-cell">
      <div className="issue-config-item">
        <CatalogIcon icon={icon} fallback={type?.level === 'epic' ? 'bolt' : type?.level === 'subtask' ? 'layers'
          : 'outwardKey' in item ? 'link' : scheme ? 'layers' : 'checkSquare'} />
        <div>
          <strong>{item.name}</strong>
          {'description' in item && item.description && <p className="muted issue-config-description">{item.description}</p>}
          {'isDefault' in item && item.isDefault && <DefaultBadge />}
          {scheme?.systemDefault && <Badge text={t('issue-config.schemeDefault')} />}
        </div>
      </div>
    </DataCell>
    {type && <DataCell label={t('issue-config.level')}>{t(`issue-config.level.${type.level}`)}</DataCell>}
    {'color' in item && <DataCell label={t('issue-config.color')}>
      {item.color && <span className="issue-config-color">
        <span style={{backgroundColor: item.color}} aria-hidden="true" />
        <code>{item.color}</code>
      </span>}
    </DataCell>}
    {'outwardKey' in item && <>
      <DataCell label={t('issue-config.outward')}>{item.outward}</DataCell>
      <DataCell label={t('issue-config.inward')}>{item.inward}</DataCell>
    </>}
    {scheme && <>
      <DataCell label={t('issue-config.members')}><SchemeMembers scheme={scheme} names={names} priority={priorityScheme} /></DataCell>
      <DataCell label={t('workspace.projects')}>{t('issue-config.projectCount', {count: number(scheme.projectCount)})}</DataCell>
    </>}
    <DataCell className="issue-config-actions-cell">
      {scheme?.systemDefault ? <span className="muted">{t('issue-config.systemHint')}</span> : <div className="issue-config-row-actions">
        <button type="button" className="text-btn" aria-label={t('issue-config.editItem', {name: item.name})} onClick={onEdit}>
          {t('issue-config.edit')}
        </button>
        {!protectedEntry && <button type="button" className="text-btn issue-config-remove"
          aria-label={t('issue-config.deleteItem', {name: item.name})} onClick={onDelete}>{t('issue-config.delete')}</button>}
      </div>}
    </DataCell>
  </tr>;
}

function DeleteEntry({kind, item, path, close, done}: {
  kind: IssueConfigKind; item: IssueConfigEntry; path: string; close: () => void; done: (migrationId?: string) => void;
}) {
  const {t} = useText();
  const task = useTask();
  const entryPath = path + '/' + item.id;
  const usage = useResource<CatalogueUsage>(entryPath + '/usage');
  const defaultEntry = 'isDefault' in item && item.isDefault;
  const required = !isScheme(kind) && (defaultEntry || usage.data?.needsReplacement);
  const choices = usePages<IssueConfigEntry>(required ? path : null);
  const [replacement, select] = useState('');
  const [removeLinks, setRemoveLinks] = useState(false);
  const prompt = t('issue-config.deleteDescription', {name: item.name});
  const candidates = choices.items.filter(candidate =>
    candidate.id !== item.id &&
    (!('level' in item) || ('level' in candidate && candidate.level === item.level)) &&
    (!('symmetric' in item) || ('symmetric' in candidate && candidate.symmetric === item.symmetric)));
  const canDelete = usage.data && !usage.error && (!required || removeLinks || !!replacement);
  return <Dialog title={prompt} close={close} busy={task.busy}>
    <form className="issue-config-form" onSubmit={event => {
      event.preventDefault();
      if (!canDelete || task.busy) return;
      void task.run(async () => {
        const params = new URLSearchParams({version: String(item.version)});
        if (required && removeLinks) params.set('removeLinks', 'true');
        else if (required && replacement) params.set('replacementId', replacement);
        const result = await command<MigrationRef | undefined>(entryPath + '?' + params.toString(), 'DELETE');
        done(result?.migrationId);
      });
    }}>
      {usage.data && <IssueUsageCount count={usage.data.issueCount} />}
      {!usage.data && !usage.error && <Loading />}
      <Notice error={usage.error} />
      {usage.error && <button type="button" className="text-btn" onClick={usage.refresh}>{t('workspace.retry')}</button>}
      {required && <>
        <Field label={t('issue-config.deleteReplacement')}
          hint={defaultEntry ? 'issue-config.deleteDefaultHint' : 'issue-config.deleteReplacementHint'}>
          <select value={removeLinks ? '' : replacement} disabled={removeLinks || task.busy}
            required={!removeLinks} onChange={event => select(event.target.value)}>
            <option value="" disabled>{t('issue-config.noChoice')}</option>
            {candidates.map(candidate => <option value={candidate.id} key={candidate.id}>{candidate.name}</option>)}
          </select>
        </Field>
        {!choices.loaded && !choices.error && <Loading />}
        <Notice error={choices.error} />
        {choices.hasMore && <div>
          <button type="button" className="text-btn" disabled={choices.busy} onClick={choices.more}>{t('workspace.more')}</button>
        </div>}
        {kind === 'link-types' && <label className="issue-config-check">
          <input type="checkbox" checked={removeLinks} onChange={event => setRemoveLinks(event.target.checked)} disabled={task.busy} />
          {t('issue-config.removeLinks')}
        </label>}
      </>}
      <Notice error={task.error} />
      <div className="button-row issue-config-form-actions">
        <button className="btn" type="button" onClick={close} disabled={task.busy} data-initial-focus>{t('workspace.cancel')}</button>
        <button className="btn danger" type="submit" disabled={task.busy || !canDelete}>{t('issue-config.delete')}</button>
      </div>
    </form>
  </Dialog>;
}
