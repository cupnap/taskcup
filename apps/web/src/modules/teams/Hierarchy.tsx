import {useEffect, useId, useRef, useState} from 'react';
import {Link} from 'react-router-dom';
import {updateIssueHierarchySchema, type IssueConfigType, type IssueHierarchySettings} from '@taskcup/shared';
import {RequestError, command, send} from '../../client';
import {useText, type MessageKey} from '../../i18n';
import {useSession} from '../../session';
import {Field, Input, Loading, Notice, Title} from '../../ui/components';
import {usePages, useResource, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {catalogPath, Dialog} from '../issue-config/controls';
import {hierarchyPath} from './paths';

type Level = IssueHierarchySettings['levels'][number];
type Transfer = NonNullable<IssueHierarchySettings['transfer']>;
const moving = (transfer: Transfer | undefined) => transfer?.state === 'queued' || transfer?.state === 'running';
const polling = {interval: 1200, until: (settings: IssueHierarchySettings | undefined) => !moving(settings?.transfer)};

const defaultNames = new Map<number, {stored: string; label: MessageKey}>([
  [-1, {stored: 'Subtask', label: 'teams.subtask'}],
  [0, {stored: 'Story', label: 'teams.story'}],
  [1, {stored: 'Epic', label: 'teams.epic'}],
]);

export function HierarchyPage() {
  const {user} = useSession();
  const allowed = user?.actions?.includes('teams.hierarchy.manage');
  const settings = useResource<IssueHierarchySettings>(allowed ? hierarchyPath : null, polling);
  if (!allowed) return <Notice error="FORBIDDEN" />;
  return <section className="teams-screen">
    {settings.data ? <HierarchyForm key={settings.data.version} initial={settings.data} reload={settings.refresh} /> : <>
      <HierarchyHeading />
      <Notice error={settings.error} />
      {settings.error ? <Retry retry={settings.refresh} /> : <Loading />}
    </>}
  </section>;
}

function Retry({retry}: {retry: () => void}) {
  const {t} = useText();
  return <button className="text-btn" type="button" onClick={retry}>{t('workspace.retry')}</button>;
}

function HierarchyHeading({add, disabled}: {add?: () => void; disabled?: boolean}) {
  const {t} = useText();
  return <>
    <Title title={t('teams.hierarchy')}>
      {add && <button className="btn" type="button" onClick={add} disabled={disabled}>
        <Icon name="plus" />{t('teams.addLevel')}
      </button>}
    </Title>
    <p className="teams-intro muted">{t('teams.hierarchyIntro')}</p>
  </>;
}

function HierarchyForm({initial, reload}: {initial: IssueHierarchySettings; reload: () => void}) {
  const {t, number} = useText();
  const [draft, setDraft] = useState(initial);
  const [saved, setSaved] = useState(initial);
  const [confirmation, confirm] = useState<number>();
  const [requiredParents, setRequiredParents] = useState<number>();
  const requiredNotice = useRef<HTMLParagraphElement>(null);
  const [lastTransfer, setLastTransfer] = useState<Transfer>();
  const form = useRef<HTMLFormElement>(null);
  const submit = useRef<HTMLButtonElement>(null);
  const types = usePages<IssueConfigType>(catalogPath + '/types', initial.version);
  const task = useTask();
  const transfer = lastTransfer ?? initial.transfer;
  useEffect(() => setLastTransfer(undefined), [initial]);
  useEffect(() => {
    if (task.error === 'HIERARCHY_REQUIRED_PARENTS') requiredNotice.current?.focus();
  }, [task.error, requiredParents]);
  const locked = task.busy || (transfer !== undefined && transfer.state !== 'completed');
  const changed = JSON.stringify(draft.levels) !== JSON.stringify(saved.levels);
  const assigned = new Map(draft.levels.flatMap(level => level.typeIds.map(id => [id, level.level] as const)));

  function nameLevel(number: number, name: string) {
    update(levels => levels.map(level => level.level === number ? {...level, name} : level));
  }

  function update(change: (levels: Level[]) => Level[]) {
    task.clear();
    setDraft(settings => ({...settings, levels: change(settings.levels)}));
  }

  function focusLevel(level: number) {
    requestAnimationFrame(() => form.current?.querySelector<HTMLInputElement>(`[data-level="${level}"] input`)?.focus());
  }

  function addLevel() {
    const level = draft.levels.length - 1;
    const label = t('teams.initiative');
    const name = level === 2 && !draft.levels.some(item => item.name === label) ? label : '';
    update(levels => [...levels, {level, name, typeIds: []}]);
    focusLevel(level);
  }

  function reassign(id: string, level: number) {
    update(levels => levels.map(item => item.level === level
      ? {...item, typeIds: [...item.typeIds, id]}
      : {...item, typeIds: item.typeIds.filter(typeId => typeId !== id)}));
  }

  function removeLevel(level: Level) {
    update(levels => levels.filter(item => item.level !== level.level).map(item => {
      if (item.level === 0) return {...item, typeIds: [...item.typeIds, ...level.typeIds]};
      return item.level > level.level ? {...item, level: item.level - 1} : item;
    }));
    focusLevel(level.level - 1);
  }

  function loadLatest() {
    task.clear();
    setDraft(saved);
    reload();
  }

  function save(confirmed: boolean) {
    setRequiredParents(undefined);
    void task.run(async () => {
      const submitted = {version: draft.version, levels: draft.levels, ...(confirmed && {confirm: true})};
      let updated: IssueHierarchySettings;
      try {
        updated = await send<IssueHierarchySettings>(hierarchyPath, 'PATCH', updateIssueHierarchySchema, submitted);
      } catch (error) {
        if (error instanceof RequestError && error.details && typeof error.details === 'object' &&
            'total' in error.details && typeof error.details.total === 'number') {
          if (error.code === 'HIERARCHY_LINKS_IN_USE' && !confirmed) {
            confirm(error.details.total);
            return;
          }
          if (error.code === 'HIERARCHY_REQUIRED_PARENTS') {
            confirm(undefined);
            setRequiredParents(error.details.total);
          }
        }
        throw error;
      }
      confirm(undefined);
      setSaved(updated);
      setDraft(updated);
      if (updated.transfer) {
        setLastTransfer(updated.transfer);
        reload();
      }
    }, 'workspace.saved');
  }

  function retryTransfer() {
    if (!transfer) return;
    void task.run(async () => {
      const next = await command<IssueHierarchySettings>(hierarchyPath + '/transfers/' + transfer.id + '/retry', 'POST');
      setLastTransfer(next.transfer);
      reload();
    });
  }

  return <>
    <HierarchyHeading add={addLevel} disabled={locked || draft.levels.length >= 33} />
    {transfer && <HierarchyProgress transfer={transfer} busy={task.busy} retry={retryTransfer} />}
    <form ref={form} className="teams-hierarchy-form" onSubmit={event => {
      event.preventDefault();
      if (!locked && changed) save(false);
    }}>
      <ol className="teams-hierarchy-levels">
        {[...draft.levels].reverse().map(level => <HierarchyLevel key={level.level} level={level} types={types.items}
          assigned={assigned} disabled={locked} rename={name => nameLevel(level.level, name)}
          move={id => reassign(id, level.level)} remove={() => removeLevel(level)} />)}
      </ol>
      <Notice error={types.error} />
      {types.hasMore && <button className="text-btn" type="button" onClick={types.more} disabled={types.busy}>{t('teams.moreTypes')}</button>}
      {task.error === 'HIERARCHY_REQUIRED_PARENTS' && requiredParents !== undefined
        ? <p ref={requiredNotice} tabIndex={-1} role="alert" className="notice error">
          {t('teams.requiredParents', {count: number(requiredParents)})}
        </p>
        : <Notice error={confirmation === undefined ? task.error : undefined}
          success={confirmation === undefined && !locked ? task.success : undefined} />}
      {task.error === 'CONFLICT' && <Retry retry={loadLatest} />}
      <div className="button-row teams-hierarchy-actions">
        <Link to="/admin/issue-config/types">{t('issue-config.types')}</Link>
        <div className="button-row">
          <button className="btn" type="button" disabled={!changed || locked} onClick={() => {
            task.clear();
            setDraft(saved);
          }}>{t('workspace.cancel')}</button>
          <button className="btn primary" type="submit" ref={submit} disabled={!changed || locked}>{t('issues.save')}</button>
        </div>
      </div>
    </form>
    {confirmation !== undefined && <ConfirmHierarchyChange total={confirmation} busy={task.busy}
      close={() => {
        confirm(undefined);
        task.clear();
        requestAnimationFrame(() => submit.current?.focus());
      }} error={task.error} submit={() => save(true)} />}
  </>;
}

function ConfirmHierarchyChange({total, busy, close, submit, error}: {
  total: number; busy: boolean; close: () => void; submit: () => void; error?: string;
}) {
  const {t, number} = useText();
  return <Dialog title={t('teams.confirmHierarchy')} close={close} busy={busy}>
    <div className="stack teams-form">
      <p>{t('teams.confirmHierarchyHint', {count: number(total)})}</p>
      <Notice error={error} />
      <div className="button-row teams-form-actions">
        <button type="button" className="btn" onClick={close} disabled={busy} data-initial-focus>{t('workspace.cancel')}</button>
        <button type="button" className="btn primary" onClick={submit} disabled={busy}>{t('teams.applyHierarchy')}</button>
      </div>
    </div>
  </Dialog>;
}

function HierarchyProgress({transfer, busy, retry}: {transfer: Transfer; busy: boolean; retry: () => void}) {
  const {t, number} = useText();
  return <section className="panel teams-hierarchy-progress">
    <div role="status">
      <strong>{t(`teams.transfer.${transfer.state}`)}</strong>
      <p>{t('teams.transferCount', {processed: number(transfer.processed), total: number(transfer.total)})}</p>
    </div>
    {moving(transfer) && <progress aria-label={t('teams.transferProgress')} value={transfer.processed} max={Math.max(1, transfer.total)} />}
    {transfer.state === 'failed' && <>
      <Notice error={transfer.errorCode ?? undefined} />
      <button type="button" className="btn" disabled={busy} onClick={retry}>{t('workspace.retry')}</button>
    </>}
  </section>;
}

function HierarchyLevel({level, types, assigned, disabled, rename, move, remove}: {
  level: Level; types: IssueConfigType[]; assigned: ReadonlyMap<string, number>; disabled: boolean;
  rename: (name: string) => void; move: (id: string) => void; remove: () => void;
}) {
  const {t, number} = useText();
  const heading = useId();
  const label = {number: number(level.level)};
  const base = defaultNames.get(level.level);
  const name = base && base.stored === level.name ? t(base.label) : level.name;
  const current = types.filter(type => assigned.get(type.id) === level.level);
  const other = types.filter(type => assigned.get(type.id) !== level.level && (type.level === 'subtask') === (level.level === -1));
  const hidden = level.typeIds.length - current.length;
  return <li className="teams-hierarchy-level" data-level={level.level} aria-labelledby={heading}>
    <div className="teams-hierarchy-name">
      <span id={heading} className="teams-hierarchy-tag">{t('teams.level', label)}</span>
      <Input label={t('teams.levelName', label)} value={name} required maxLength={120} disabled={disabled}
        onChange={event => rename(event.currentTarget.value)} />
    </div>
    <div className="teams-hierarchy-types">
      <span className="teams-control-label">{t('teams.levelTypes')}</span>
      <div className="teams-type-chips">
        {current.map(type => <span key={type.id}>{type.name}</span>)}
        {hidden > 0 && <span>{t('teams.unknownTypeCount', {count: number(hidden)})}</span>}
        {!level.typeIds.length && <small className="muted">{t('teams.noLevelTypes')}</small>}
      </div>
      {other.length > 0 && <Field label={t('teams.chooseTypeForLevel', label)}>
        <select value="" disabled={disabled} onChange={event => move(event.currentTarget.value)}>
          <option value="" disabled>{t('teams.chooseType')}</option>
          {other.map(type => <option value={type.id} key={type.id}>{type.name}</option>)}
        </select>
      </Field>}
    </div>
    {level.level > 1 && <button type="button" className="icon-btn teams-remove" disabled={disabled}
      aria-label={t('teams.removeLevel', label)} title={t('teams.removeLevel', label)} onClick={remove}>
      <Icon name="close" />
    </button>}
  </li>;
}
