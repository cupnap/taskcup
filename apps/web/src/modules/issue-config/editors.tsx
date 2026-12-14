import { useState } from 'react';
import {
  issueConfigLinkInput, issueConfigPriorityInput, issueConfigResolutionInput, issueConfigSchemeInput, issueConfigTypeInput,
  type IssueConfigEntry, type IssueConfigKind, type IssueConfigScheme, type IssueConfigSchemeKind, type IssueConstantTranslations,
} from '@taskcup/shared';
import { send } from '../../client';
import { useText } from '../../i18n';
import { Field, Input, Loading, Notice } from '../../ui/components';
import { usePages, useResource, useTask } from '../../ui/hooks';
import {
  catalogPath, Dialog, IconPicker, isScheme, memberKind, removedInUse, ReplacementFields, replacementsFor, type CatalogueUsage, type Member,
} from './controls';
import {ConstantTranslations} from './ConstantTranslations';

const schemas = {
  types: issueConfigTypeInput,
  priorities: issueConfigPriorityInput,
  resolutions: issueConfigResolutionInput,
  'link-types': issueConfigLinkInput,
  'type-schemes': issueConfigSchemeInput,
  'priority-schemes': issueConfigSchemeInput,
};

type Props = {kind: IssueConfigKind; item?: IssueConfigEntry; close: () => void; saved: (migrationId?: string) => void};
type Values = Record<string, unknown>;

export function CatalogEditor({kind, item, close, saved}: Props) {
  const {t} = useText();
  const task = useTask();
  const schema = schemas[kind];
  function save(input: Values) {
    void task.run(async () => {
      const result = await send<IssueConfigEntry>(catalogPath + '/' + kind + (item ? '/' + item.id : ''), item ? 'PATCH' : 'POST', {
        parse(value) {
          return {...schema.parse(value), ...(item && {version: item.version})};
        },
      }, input);
      saved('migrationId' in result ? result.migrationId : undefined);
    });
  }
  return <Dialog title={item ? t('issue-config.editTitle', {name: item.name}) : t(`issue-config.add.${kind}`)} close={close} busy={task.busy}>
    {isScheme(kind)
      ? <SchemeEditor kind={kind} item={item && 'memberIds' in item ? item : undefined}
        save={save} close={close} task={task} />
      : <EntryEditor kind={kind} item={item} save={save} close={close} task={task} />}
  </Dialog>;
}

function FormActions({busy, blocked, error, close}: {busy: boolean; blocked?: boolean; error?: string; close: () => void}) {
  const {t} = useText();
  return <>
    <Notice error={error} />
    <div className="button-row issue-config-form-actions">
      <button type="submit" className="btn primary" disabled={busy || blocked}>{t('workspace.save')}</button>
      <button type="button" className="btn" disabled={busy} onClick={close}>{t('workspace.cancel')}</button>
    </div>
  </>;
}

type FormState = {save: (input: Values) => void; close: () => void; task: ReturnType<typeof useTask>};
function EntryEditor({kind, item, save, close, task}: {
  kind: Exclude<IssueConfigKind, IssueConfigSchemeKind>; item?: IssueConfigEntry;
} & FormState) {
  const {t} = useText();
  const link = item && 'outwardKey' in item ? item : undefined;
  const [symmetric, setSymmetric] = useState(link?.symmetric ?? false);
  const [outward, setOutward] = useState(link?.outward ?? '');
  const [translations, setTranslations] = useState<IssueConstantTranslations>(item && 'translations' in item ? item.translations ?? {} : {});
  return <form className="issue-config-form" onSubmit={event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const name = form.get('name');
    if (kind === 'link-types') {
      save({name, outward, inward: symmetric ? outward : form.get('inward'), symmetric});
      return;
    }
    const position = form.get('position');
    const base = {name, description: form.get('description'), position: position ? Number(position) : undefined, translations};
    if (kind === 'types') save({...base, level: form.get('level'), icon: form.get('icon') || null});
    if (kind === 'priorities') save({...base, isDefault: form.has('isDefault'),
      icon: form.get('icon') || null, color: form.get('color') || null});
    if (kind === 'resolutions') save({...base, isDefault: form.has('isDefault')});
  }}>
    <Input label={t('issue-config.name')} name="name" defaultValue={item?.name} required maxLength={120} data-initial-focus />
    {kind === 'link-types'
      ? <>
        <label className="issue-config-check">
          <input type="checkbox" checked={symmetric} onChange={event => setSymmetric(event.target.checked)} />
          {t('issue-config.symmetric')}
        </label>
        <Input label={t('issue-config.outward')} name="outward" value={outward}
          onChange={event => setOutward(event.target.value)} maxLength={120} required />
        <Input label={t('issue-config.inward')} name="inward"
          {...(symmetric ? {value: outward} : {defaultValue: link?.inward})} disabled={symmetric} key={String(symmetric)} maxLength={120} required />
      </>
      : <>
        <Field label={t('issue-config.description')}>
          <textarea name="description" defaultValue={item && 'description' in item ? item.description : ''} rows={3} maxLength={2000} />
        </Field>
        <ConstantTranslations value={translations} onChange={setTranslations} />
        <div className="issue-config-fields">
          <Input label={t('issue-config.position')} name="position" type="number" min={1} max={1_000_000}
            defaultValue={item && 'position' in item ? item.position : undefined} hint="issue-config.positionHint" />
          {kind === 'types' && <Field label={t('issue-config.level')}>
            <select name="level" defaultValue={item && 'level' in item ? item.level : 'standard'}>
              {issueConfigTypeInput.shape.level.options.map(level => <option key={level} value={level}>{t(`issue-config.level.${level}`)}</option>)}
            </select>
          </Field>}
          {kind === 'priorities' && <Input label={t('issue-config.color')} name="color" pattern="#[0-9a-fA-F]{6}"
            maxLength={7} spellCheck={false} hint="issue-config.colorHint"
            defaultValue={item && 'color' in item ? item.color ?? '' : ''} />}
          {kind !== 'resolutions' && <IconPicker value={item && 'icon' in item ? item.icon : undefined} />}
        </div>
        {kind !== 'types' && <label className="issue-config-check">
          <input type="checkbox" name="isDefault" defaultChecked={item && 'isDefault' in item ? item.isDefault : false} />
          {t('issue-config.default')}
        </label>}
      </>}
    <FormActions close={close} busy={task.busy} error={task.error} />
  </form>;
}

function SchemeEditor({kind, item, save, close, task}: {
  kind: IssueConfigSchemeKind; item?: IssueConfigScheme;
} & FormState) {
  const {t, number} = useText();
  const members = usePages<Member>(catalogPath + '/' + memberKind(kind));
  const usage = useResource<CatalogueUsage>(item ? catalogPath + '/' + kind + '/' + item.id + '/usage' : null);
  const [order, setOrder] = useState(item?.memberIds ?? []);
  const [defaultId, chooseDefault] = useState(item?.defaultId ?? '');
  const [replacements, replace] = useState<Record<string, string>>({});
  const ordered = kind === 'type-schemes';
  const index = new Map(members.items.map(entry => [entry.id, entry]));
  const available = members.items.filter(entry => order.includes(entry.id));
  const unavailable = order.filter(id => !index.has(id));
  const nameOf = (id: string) => index.get(id)?.name ?? t('issue-config.unloaded');
  const selectedIds = ordered ? order : [...available.map(entry => entry.id), ...unavailable];
  const defaultCandidates = selectedIds.filter(id => index.get(id)?.level !== 'subtask');
  const defaultChoice = defaultCandidates.includes(defaultId) ? defaultId : defaultCandidates[0] ?? '';
  const before = item?.memberIds ?? [];
  const selected = replacementsFor(before, order, replacements, usage.data?.byEntry);
  const missing = removedInUse(before, order, usage.data?.byEntry).some(id => !selected[id]);
  const blocked = !defaultChoice || missing || (!!item && (!usage.data || !!usage.error));

  function move(position: number, offset: number) {
    const adjacent = position + offset;
    if (adjacent < 0 || adjacent >= order.length) return;
    const next = [...order];
    [next[position], next[adjacent]] = [next[adjacent]!, next[position]!];
    setOrder(next);
  }

  return <form className="issue-config-form" onSubmit={event => {
    event.preventDefault();
    if (blocked || task.busy) return;
    const form = new FormData(event.currentTarget);
    save({name: form.get('name'), description: form.get('description'), memberIds: selectedIds,
      defaultId: defaultChoice, replacements: selected});
  }}>
    <Input label={t('issue-config.name')} name="name" defaultValue={item?.name} required maxLength={120} data-initial-focus />
    <Field label={t('issue-config.description')}>
      <textarea name="description" defaultValue={item?.description} rows={2} maxLength={2000} />
    </Field>
    <div className="issue-config-members">
      <fieldset>
        <legend>{t('issue-config.members')}</legend>
        {!members.loaded && !members.error && <Loading />}
        <Notice error={members.error} />
        {members.loaded && !members.items.length && <p className="muted">{t(`issue-config.empty.${memberKind(kind)}`)}</p>}
        {members.items.length > 0 && <div className="issue-config-picker">
          {members.items.map(entry => <label className="issue-config-check" key={entry.id}>
            <input type="checkbox" checked={order.includes(entry.id)} disabled={!order.includes(entry.id) && order.length >= 150}
              onChange={event => setOrder(event.target.checked ? [...order, entry.id] : order.filter(id => id !== entry.id))} />
            {entry.name}
          </label>)}
        </div>}
        {members.hasMore && <button type="button" className="text-btn" onClick={members.more} disabled={members.busy}>{t('workspace.more')}</button>}
      </fieldset>
      <fieldset>
        <legend>{t(ordered ? 'issue-config.chosen' : 'issue-config.selectedPriorities')}</legend>
        {order.length === 0 && <p className="muted">{t('issue-config.membersHint')}</p>}
        {ordered && order.length > 0 && <ol className="issue-config-order">
          {order.map((id, position) => <li key={id}>
            <span>{number(position + 1)}</span>
            <strong>{nameOf(id)}</strong>
            <button type="button" className="text-btn" aria-label={t('issue-config.up', {name: nameOf(id)})}
              aria-disabled={position === 0} onClick={() => move(position, -1)}>{t('issue-config.moveUp')}</button>
            <button type="button" className="text-btn" aria-label={t('issue-config.down', {name: nameOf(id)})}
              aria-disabled={position === order.length - 1} onClick={() => move(position, 1)}>{t('issue-config.moveDown')}</button>
          </li>)}
        </ol>}
        {!ordered && order.length > 0 && <ul className="issue-config-preview">
          {available.map(entry => <li key={entry.id}>{entry.name}</li>)}
          {unavailable.map(id => <li key={id} className="muted">{nameOf(id)}</li>)}
        </ul>}
      </fieldset>
    </div>
    <Field label={t('issue-config.default')} hint={kind === 'type-schemes' ? 'issue-config.defaultHint' : undefined}>
      <select value={defaultChoice} onChange={event => chooseDefault(event.target.value)} required>
        <option value="" disabled>{t('issue-config.noChoice')}</option>
        {defaultCandidates.map(id => <option key={id} value={id}>{nameOf(id)}</option>)}
      </select>
    </Field>
    {item && !usage.data && !usage.error && <Loading />}
    <Notice error={usage.error} />
    {(usage.error || task.error === 'ISSUE_CONFIG_REPLACEMENT_REQUIRED') &&
      <button type="button" className="text-btn" onClick={usage.refresh}>{t('issue-config.refresh')}</button>}
    <ReplacementFields before={before} after={order} members={members.items} usage={usage.data?.byEntry}
      selected={selected} disabled={task.busy} change={(id, newId) => replace(old => ({...old, [id]: newId}))} />
    <FormActions close={close} busy={task.busy} blocked={blocked} error={task.error} />
  </form>;
}
