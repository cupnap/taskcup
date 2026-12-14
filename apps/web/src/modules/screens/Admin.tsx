import { useRef, useState, type FormEvent } from 'react';
import {
  screenCreateFields, screenEntryInputSchema, screenEntryUpdateSchema, workflowCoreFields, type Screen, type ScreenKind,
  type ScreenSaveWarning, type ScreenScheme, type ScreenTab, type TypeScreenScheme,
} from '@taskcup/shared';
import { command, send } from '../../client';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Field, Input, Loading, Notice, Title } from '../../ui/components';
import { usePages, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { newId } from '../../ui/id';
import { IssueDialog } from '../issues/common';
import { ChoiceSelect, MoreChoices, OrderButtons, reorder, useScreenLabels, type Choice } from './controls';
import { screenFieldLabels } from './issue-ui';

const screenAdminPath = '/admin/screens';
type Entry = Screen | ScreenScheme | TypeScreenScheme;
type EditorState = {mode: 'add' | 'edit' | 'copy'; source?: Entry};
type Mapping = TypeScreenScheme['mappings'][number];

export function ScreenCatalog({kind}: {kind: ScreenKind}) {
  const {user} = useSession();
  if (!user?.actions?.includes('screens.manage')) return <Notice error="FORBIDDEN" />;
  return <Catalog key={kind} kind={kind} />;
}

function Catalog({kind}: {kind: ScreenKind}) {
  const {t, number} = useText();
  const [revision, refresh] = useState(0);
  const [editor, edit] = useState<EditorState>();
  const [deleting, remove] = useState<Entry>();
  const [success, setSuccess] = useState<'workspace.saved' | 'screens.removed' | 'screens.savedFieldsRemoved'>();
  const trigger = useRef<HTMLButtonElement>(null);
  const path = screenAdminPath + '/' + kind;
  const catalog = usePages<Entry>(path, revision);

  function finished(message?: typeof success) {
    edit(undefined);
    remove(undefined);
    setSuccess(message);
    refresh(value => value + 1);
    requestAnimationFrame(() => trigger.current?.focus());
  }

  return <section className="screen-catalog">
    <Title title={t(`screens.${kind}`)}>
      <button type="button" className="btn primary" ref={trigger}
        onClick={() => {setSuccess(undefined); edit({mode: 'add'});}}>
        <Icon name="plus" />{t(`screens.add.${kind}`)}
      </button>
    </Title>
    <p className="muted screen-intro">{t(`screens.intro.${kind}`)}</p>
    <Notice error={catalog.error} success={success === 'screens.savedFieldsRemoved' ? undefined : success} />
    {success === 'screens.savedFieldsRemoved' && <p className="notice screen-save-warning" role="status">
      <Icon name="warning" />{t(success)}
    </p>}
    {catalog.error && !catalog.loaded && <button type="button" className="text-btn" onClick={() => refresh(value => value + 1)}>
      {t('workspace.retry')}
    </button>}
    {!catalog.loaded && !catalog.error && <Loading />}
    {catalog.loaded && !catalog.items.length && <div className="panel screen-settings-panel">
      <p className="muted">{t(`screens.empty.${kind}`)}</p>
    </div>}
    {!!catalog.items.length && <ul className="screen-entries panel" aria-label={t(`screens.${kind}`)}>
      {catalog.items.map(item => <li key={item.id} className="screen-entry">
        <div className="screen-entry-main">
          <span className="screen-entry-icon"><Icon name={'tabs' in item ? 'fields' : 'layers'} /></span>
          <div className="screen-entry-name">
            <strong>{item.name}</strong>
            {item.description && <p className="muted">{item.description}</p>}
          </div>
        </div>
        <div className="screen-entry-meta muted">
          {'tabs' in item && t('screens.tabsCount', {count: number(item.tabs.length)})}
          {'mappings' in item && t('screens.mappingCount', {count: number(item.mappings.length)})}
          {'defaultScreenId' in item && t('screens.mappingCount', {count: number(
            [item.createScreenId, item.editScreenId, item.viewScreenId].filter(Boolean).length,
          )})}
        </div>
        <div className="screen-entry-actions">
          <button type="button" className="text-btn" aria-label={t('screens.editName', {name: item.name})}
            onClick={() => {setSuccess(undefined); edit({mode: 'edit', source: item});}}>{t('screens.edit')}</button>
          <button type="button" className="text-btn" aria-label={t('screens.copyName', {name: item.name})}
            onClick={() => {setSuccess(undefined); edit({mode: 'copy', source: item});}}>{t('screens.copy')}</button>
          <button type="button" className="text-btn danger" aria-label={t('screens.removeName', {name: item.name})}
            onClick={() => {setSuccess(undefined); remove(item);}}>{t('screens.remove')}</button>
        </div>
      </li>)}
    </ul>}
    {catalog.hasMore && <button type="button" className="text-btn" disabled={catalog.busy} onClick={catalog.more}>{t('workspace.more')}</button>}
    {editor && <EntryEditor kind={kind} path={path} editor={editor} close={() => edit(undefined)} reload={() => finished()}
      saved={fieldsRemoved => finished(fieldsRemoved ? 'screens.savedFieldsRemoved' : 'workspace.saved')} />}
    {deleting && <DeleteEntry path={path} item={deleting} close={() => remove(undefined)} reload={() => finished()}
      saved={() => finished('screens.removed')} />}
  </section>;
}

function DeleteEntry({path, item, close, reload, saved}: {
  path: string; item: Entry; close: () => void; reload: () => void; saved: () => void;
}) {
  const {t} = useText();
  const task = useTask();
  return <IssueDialog title={t('screens.removeName', {name: item.name})} close={() => {if (!task.busy) close();}}>
    <div className="screen-editor">
      <p>{t('screens.confirmRemove', {name: item.name})}</p>
      <Notice error={task.error} />
      <div className="screen-actions">
        {task.error === 'SCREEN_STALE' && <button type="button" className="text-btn" onClick={reload}>{t('screens.reload')}</button>}
        <button type="button" className="btn" disabled={task.busy} data-initial-focus onClick={close}>{t('screens.cancel')}</button>
        <button type="button" className="btn danger" disabled={task.busy} onClick={() => void task.run(async () => {
          await command(path + '/' + item.id + '?' + new URLSearchParams({version: String(item.version)}), 'DELETE');
          saved();
        })}>{t('screens.remove')}</button>
      </div>
    </div>
  </IssueDialog>;
}

const operationKeys = ['create', 'edit', 'view'] as const;

function EntryEditor({kind, path, editor, close, reload, saved}: {
  kind: ScreenKind; path: string; editor: EditorState; close: () => void; reload: () => void;
  saved: (fieldsRemoved: boolean) => void;
}) {
  const {t} = useText();
  const task = useTask();
  const source = editor.source;
  const screen = source && 'tabs' in source ? source : undefined;
  const scheme = source && 'defaultScreenId' in source ? source : undefined;
  const typeScheme = source && 'mappings' in source ? source : undefined;
  const [tabs, setTabs] = useState<ScreenTab[]>(() => screen?.tabs ?? [{id: newId(), name: t('screens.screenTab'), fields: ['title']}]);
  const [required, setRequired] = useState(screen?.required ?? []);
  const [defaultId, setDefault] = useState(scheme?.defaultScreenId ?? typeScheme?.defaultSchemeId ?? '');
  const [operations, setOperations] = useState({
    create: scheme?.createScreenId ?? '', edit: scheme?.editScreenId ?? '', view: scheme?.viewScreenId ?? '',
  });
  const [mappings, setMappings] = useState(typeScheme?.mappings ?? []);
  const choices = usePages<Choice>(kind === 'screen-schemes' ? screenAdminPath + '/screens'
    : kind === 'type-screen-schemes' ? screenAdminPath + '/screen-schemes' : null);
  const existing = editor.mode === 'edit' ? source : undefined;
  const title = editor.mode === 'copy' && source ? t('screens.copyTitle', {name: source.name})
    : existing ? t('screens.editName', {name: existing.name}) : t(`screens.add.${kind}`);
  const copySuffix = ' ' + t('screens.copySuffix');
  const initialName = editor.mode === 'copy' && source ? source.name.slice(0, 120 - copySuffix.length).replace(/\p{Cs}$/u, '') + copySuffix : source?.name;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (task.busy) return;
    const form = new FormData(event.currentTarget);
    const metadata = {name: form.get('name'), description: form.get('description')};
    const input = kind === 'screens' ? {...metadata, tabs, required}
      : kind === 'screen-schemes' ? {...metadata, defaultScreenId: defaultId, createScreenId: operations.create || null,
        editScreenId: operations.edit || null, viewScreenId: operations.view || null}
        : {...metadata, defaultSchemeId: defaultId, mappings};
    void task.run(async () => {
      type SaveResult = Entry & {warnings?: ScreenSaveWarning[]};
      const result = existing
        ? await send<SaveResult>(path + '/' + existing.id, 'PATCH', screenEntryUpdateSchema, {...input, version: existing.version})
        : await send<SaveResult>(path, 'POST', screenEntryInputSchema, input);
      saved(result.warnings?.some(warning => warning.code === 'SCREEN_FIELDS_REMOVED') ?? false);
    });
  }

  return <IssueDialog title={title} close={() => {if (!task.busy) close();}}>
    <form className="screen-editor" onSubmit={submit}>
      <Input name="name" label={t('screens.name')} defaultValue={initialName} required maxLength={120} data-initial-focus />
      <Field label={t('screens.description')}><textarea name="description" rows={2} maxLength={2000} defaultValue={source?.description} /></Field>
      {kind === 'screens' ? <TabsEditor tabs={tabs} setTabs={setTabs} required={required} setRequired={setRequired} />
        : <>
          <ChoiceSelect label={t(kind === 'screen-schemes' ? 'screens.operation.default' : 'screens.defaultScheme')}
            value={defaultId} placeholder={t('screens.choose')} choices={choices.items} change={setDefault} required
            fallback={t(kind === 'screen-schemes' ? 'screens.screenUnavailable' : 'screens.schemeUnavailable')} />
          {choices.loaded && choices.items.length === 0 && <p className="muted">{t('screens.missingPrerequisite')}</p>}
          {kind === 'screen-schemes' ? <fieldset className="screen-editor-group">
            <legend>{t('screens.operation')}</legend>
            {operationKeys.map(operation => <ChoiceSelect key={operation} label={t(`screens.operation.${operation}`)}
              value={operations[operation]} placeholder={t('screens.useDefault')} choices={choices.items}
              change={id => setOperations(old => ({...old, [operation]: id}))} fallback={t('screens.screenUnavailable')} />)}
          </fieldset> : <Mappings choices={choices.items} mappings={mappings} change={setMappings} />}
          <MoreChoices choices={choices} />
        </>}
      <Notice error={task.error} />
      <div className="screen-actions">
        {task.error === 'SCREEN_STALE' && <button type="button" className="text-btn" onClick={reload}>{t('screens.reload')}</button>}
        <button type="button" className="btn" disabled={task.busy} onClick={close}>{t('screens.cancel')}</button>
        <button type="submit" className="btn primary" disabled={task.busy}>{t('screens.save')}</button>
      </div>
    </form>
  </IssueDialog>;
}

function Mappings({mappings, choices, change}: {mappings: Mapping[]; choices: readonly Choice[]; change: (items: Mapping[]) => void}) {
  const {t} = useText();
  const types = usePages<Choice>(screenAdminPath + '/options?kind=types');
  const [typeId, setType] = useState('');
  const [schemeId, setScheme] = useState('');
  const available = types.items.filter(item => !mappings.some(mapping => mapping.typeId === item.id));
  return <fieldset className="screen-editor-group">
    <legend>{t('screens.mappings')}</legend>
    {!mappings.length && <p className="muted">{t('screens.mappingEmpty')}</p>}
    {mappings.map(mapping => <div className="screen-mapping" key={mapping.typeId}>
      <strong>{types.items.find(type => type.id === mapping.typeId)?.name ?? t('screens.choose')}</strong>
      <ChoiceSelect label={t('screens.mapScheme')} value={mapping.schemeId} placeholder={t('screens.choose')} choices={choices}
        fallback={t('screens.schemeUnavailable')} required change={next => change(mappings.map(old =>
          old.typeId === mapping.typeId ? {...old, schemeId: next} : old))} />
      <button type="button" className="text-btn danger" onClick={() => change(mappings.filter(old => old.typeId !== mapping.typeId))}>
        {t('screens.remove')}
      </button>
    </div>)}
    <div className="screen-mapping-new">
      <ChoiceSelect label={t('screens.issueType')} value={typeId} placeholder={t('screens.choose')} choices={available}
        fallback={t('screens.choose')} change={setType} />
      <ChoiceSelect label={t('screens.mapScheme')} value={schemeId} placeholder={t('screens.choose')} choices={choices}
        fallback={t('screens.schemeUnavailable')} change={setScheme} />
      <button type="button" className="btn" disabled={!typeId || !schemeId || mappings.length >= 300} onClick={() => {
        change([...mappings, {typeId, schemeId}]);
        setType('');
        setScheme('');
      }}><Icon name="plus" />{t('screens.addMapping')}</button>
    </div>
    <MoreChoices choices={types} />
  </fieldset>;
}

const requiredChoices: ReadonlySet<string> = new Set([...screenCreateFields, ...workflowCoreFields]);

function TabsEditor({tabs, setTabs, required, setRequired}: {
  tabs: ScreenTab[];
  setTabs: (tabs: ScreenTab[]) => void;
  required: string[];
  setRequired: (required: string[]) => void;
}) {
  const {t, number} = useText();
  const fields = usePages<Choice>(screenAdminPath + '/options?kind=fields');
  const nameOf = useScreenLabels();
  const selected = new Set(tabs.flatMap(tab => tab.fields));
  const choices = fields.items.filter(field => !selected.has(field.id)).map(field => ({...field, name: nameOf(field.id, fields.items)}));
  const tabInputs = useRef(new Map<string, HTMLInputElement>());
  const fieldSelectors = useRef(new Map<string, HTMLSelectElement>());
  function changeTab(id: string, patch: Partial<ScreenTab>) {
    setTabs(tabs.map(tab => tab.id === id ? {...tab, ...patch} : tab));
  }
  function removeField(tab: ScreenTab, id: string) {
    changeTab(tab.id, {fields: tab.fields.filter(field => field !== id)});
    if (required.includes(id)) setRequired(required.filter(field => field !== id));
  }
  function moveField(from: ScreenTab, to: string, field: string) {
    if (from.id === to) return;
    setTabs(tabs.map(tab => tab.id === from.id ? {...tab, fields: tab.fields.filter(id => id !== field)}
      : tab.id === to ? {...tab, fields: [...tab.fields, field]} : tab));
    requestAnimationFrame(() => fieldSelectors.current.get(field)?.focus());
  }
  function nextTab() {
    let position = tabs.length + 1;
    let name = t('screens.newTabName', {number: number(position)});
    while (tabs.some(tab => tab.name === name)) name = t('screens.newTabName', {number: number(++position)});
    const id = newId();
    setTabs([...tabs, {id, name, fields: []}]);
    requestAnimationFrame(() => tabInputs.current.get(id)?.focus());
  }
  return <fieldset className="screen-editor-group">
    <legend>{t('screens.tabs')}</legend>
    {tabs.map((tab, index) => <div className="screen-tab-editor" key={tab.id}>
      <div className="screen-tab-edit-heading">
        <Field label={t('screens.tabName')}><input required maxLength={120} value={tab.name}
          ref={input => {if (input) tabInputs.current.set(tab.id, input); else tabInputs.current.delete(tab.id);}}
          onChange={event => changeTab(tab.id, {name: event.target.value})} /></Field>
        <OrderButtons name={tab.name} before={index > 0 ? () => setTabs(reorder(tabs, index, index - 1)) : undefined}
          after={index + 1 < tabs.length ? () => setTabs(reorder(tabs, index, index + 1)) : undefined} />
        <button type="button" className="icon-btn danger" title={t('screens.removeTab')} aria-label={t('screens.removeTab')}
          disabled={tabs.length === 1} onClick={() => {
            const adjacent = tabs[index + 1] ?? tabs[index - 1];
            setTabs(tabs.filter(item => item.id !== tab.id));
            setRequired(required.filter(id => !tab.fields.includes(id)));
            if (adjacent) requestAnimationFrame(() => tabInputs.current.get(adjacent.id)?.focus());
          }}><Icon name="close" /></button>
      </div>
      <ul className="screen-field-list">
        {tab.fields.map((id, fieldIndex) => {
          const name = nameOf(id, fields.items);
          return <li className="screen-setting-field-row screen-tab-edit-row" key={id}>
            <strong>{name}</strong>
            <OrderButtons name={name}
              before={fieldIndex > 0 ? () => changeTab(tab.id, {fields: reorder(tab.fields, fieldIndex, fieldIndex - 1)}) : undefined}
              after={fieldIndex + 1 < tab.fields.length ? () => changeTab(tab.id, {fields: reorder(tab.fields, fieldIndex, fieldIndex + 1)}) : undefined} />
            <button type="button" className="icon-btn danger" aria-label={t('screens.removeName', {name})}
              onClick={() => removeField(tab, id)}><Icon name="close" /></button>
            {tabs.length > 1 && <select className="screen-tab-selector" value={tab.id}
              ref={element => {if (element) fieldSelectors.current.set(id, element); else fieldSelectors.current.delete(id);}}
              aria-label={t('screens.moveTab', {name})} onChange={event => moveField(tab, event.target.value, id)}>
              {tabs.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>}
            {(requiredChoices.has(id) || !Object.hasOwn(screenFieldLabels, id)) && <label className="screen-required">
              <input type="checkbox" checked={required.includes(id)} aria-label={t('screens.requiredName', {name})}
                onChange={event => setRequired(event.target.checked ? [...required, id] : required.filter(field => field !== id))} />
              {t('screens.required')}
            </label>}
          </li>;
        })}
      </ul>
      <ChoiceSelect label={t('screens.addField')} value="" placeholder={t('screens.selectField')} choices={choices}
        fallback={t('screens.fieldsUnavailable')} disabled={!choices.length || selected.size >= 300}
        change={id => {if (id) changeTab(tab.id, {fields: [...tab.fields, id]});}} />
    </div>)}
    <MoreChoices choices={fields} />
    <button type="button" className="btn" disabled={tabs.length >= 30} onClick={nextTab}>
      <Icon name="plus" />{t('screens.addTab')}
    </button>
  </fieldset>;
}
