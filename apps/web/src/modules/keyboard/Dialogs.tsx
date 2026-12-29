import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useText, type MessageKey } from '../../i18n';
import { Icon } from '../../ui/icon';
import { Notice } from '../../ui/components';
import { useKeyboardCommands, useKeyboardPreferences, usesModifier, type KeyboardCommand } from './commands';
import { modifierLabel, PreferencesFields } from './PreferencesFields';
import { useWorkLookup, workCategories, type WorkCategory } from './WorkLookup';
import { orderedSections, shortcutCatalog } from './catalog';
import './keyboard.css';

export type KeyboardDialog = 'palette' | 'operations' | 'adminSearch' | 'help';

function Keycaps({keys}: {keys: string}) {
  const {t} = useText();
  const names: Record<string, MessageKey> = {'?':'keyboard.question', '/':'keyboard.slash', '.':'keyboard.period', '-':'keyboard.minus'};
  return <span className="keyboard-keycaps">
    {keys.split(' ').map((key, index) => {
      const label = key.startsWith('Mod+') ? modifierLabel() + '+' + key.slice(4).toUpperCase() :
        usesModifier(key) ? key : key.toUpperCase();
      const name = names[key];
      return <span key={index}>
        <kbd aria-hidden={name ? true : undefined}>{label}</kbd>
        {name && <span className="sr-only">{t(name)}</span>}
      </span>;
    })}
  </span>;
}

function CommandDialog({title, done, children}: {
  title: string; done: () => void; children: (close: () => void) => ReactNode;
}) {
  const {t} = useText();
  const dialog = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const node = dialog.current;
    const previouslyFocused = document.activeElement;
    opener.current = previouslyFocused instanceof HTMLElement ? previouslyFocused : null;
    node?.showModal();
    node?.querySelector<HTMLElement>('[data-keyboard-focus]')?.focus();
    return () => {
      node?.close();
      if (previouslyFocused instanceof HTMLElement && document.activeElement === document.body)
        previouslyFocused.focus();
    };
  }, []);
  const close = () => {
    dialog.current?.close();
    if (opener.current?.isConnected) opener.current.focus({preventScroll:true});
    done();
  };
  return <dialog className="keyboard-dialog" ref={dialog} aria-labelledby={titleId}
    onCancel={event => {event.preventDefault(); close();}}
    onClick={event => {if (event.target === event.currentTarget) close();}}>
    <div className="keyboard-panel">
      <header className="keyboard-heading">
        <h2 id={titleId}>{title}</h2>
        <button type="button" className="icon-btn" onClick={close} aria-label={t('workspace.close')}>
          <Icon name="close" />
        </button>
      </header>
      {children(close)}
    </div>
  </dialog>;
}

const groups = ['global', 'navigation', 'issue'] as const;
const symbols = {up:'↑', down:'↓', enter:'↵', separator:' / '};

export function ShortcutHelp({done}: {done: () => void}) {
  const {t} = useText();
  const commands = useKeyboardCommands();
  const sections = orderedSections(new Set(commands.map(({id}) => id)));
  return <CommandDialog title={t('keyboard.help')} done={done}>{() => <div className="keyboard-help" role="region" aria-label={t('keyboard.help')} tabIndex={0}>
    <PreferencesFields initialFocus />
    <p className="keyboard-hint">{t('keyboard.shortSequence')}</p>
    {sections.map(section => <section key={section} className="keyboard-shortcut-group">
      <h3>{t(`keyboard.section.${section}`)}</h3>
      <dl>{shortcutCatalog[section].map(entry => <div key={entry.keys + entry.label}>
        <dt>{t(entry.label as MessageKey)}</dt><dd><Keycaps keys={entry.keys} /></dd>
      </div>)}</dl>
    </section>)}
  </div>}</CommandDialog>;
}

export function CommandPalette({mode, done}: {mode: Exclude<KeyboardDialog, 'help'>; done: () => void}) {
  const operations = mode === 'operations';
  const adminSearch = mode === 'adminSearch';
  const {t, locale} = useText();
  const {preferences} = useKeyboardPreferences();
  const commands = useKeyboardCommands();
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [activeId, setActive] = useState<string>();
  const [findWork, setFindWork] = useState(false);
  const work = useWorkLookup(findWork, query);
  const canFindWork = mode === 'palette' && Object.values(work.enabled).some(Boolean);
  const listId = useId();
  const search = query.trim().toLocaleLowerCase(locale);
  const matching = commands.filter(command =>
    !command.hideInPalette && (!operations || command.group === 'issue') &&
    (!adminSearch || command.id.startsWith('navigate:/admin/')) && command.label.toLocaleLowerCase(locale).includes(search));
  const findWorkLabel = t('keyboard.findWork');
  if (canFindWork && findWorkLabel.toLocaleLowerCase(locale).includes(search))
    matching.unshift({id:'find-work', label:findWorkLabel, keys:'/', group:'global', run: () => showWork()});
  const results = findWork ? work.commands : matching.sort((a, b) => groups.indexOf(a.group) - groups.indexOf(b.group));
  const chosen = Math.max(0, results.findIndex(entry => entry.id === activeId));
  const selected = results[chosen];
  const optionId = (index: number) => listId + '-' + index;
  const title = t(`keyboard.${mode}`);
  const prompt = t(findWork ? 'keyboard.searchWork' : operations ? 'keyboard.searchOperations'
    : adminSearch ? 'keyboard.searchAdminSections' : 'keyboard.search');

  function update(value: string) {
    setQuery(value);
    setActive(undefined);
  }
  function showWork(value = '') {
    setFindWork(true);
    update(value);
    input.current?.focus();
  }
  function choose(entry: KeyboardCommand, close: () => void) {
    if (entry.id !== 'find-work') close();
    entry.run();
  }
  function chooseCategory(category: WorkCategory) {
    work.select(category);
    setActive(undefined);
    input.current?.focus();
  }
  function onSearchKey(event: KeyboardEvent<HTMLInputElement>, close: () => void) {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'Enter' && selected) {
      event.preventDefault();
      choose(selected, close);
    } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && results.length) {
      event.preventDefault();
      const direction = event.key === 'ArrowDown' ? 1 : -1;
      const next = activeId ? (chosen + direction + results.length) % results.length : direction === 1 ? 0 : results.length - 1;
      setActive(results[next]?.id);
      document.getElementById(optionId(next))?.scrollIntoView({block:'nearest'});
    } else if (event.key === 'Escape') {
      event.preventDefault();
      if (findWork) {
        setFindWork(false);
        update('');
      } else close();
    }
  }

  return <CommandDialog title={title} done={done}>{close => <>
    <div className="keyboard-search-area">
      {findWork && <button className="text-btn" type="button" onClick={() => {
        setFindWork(false);
        update('');
        input.current?.focus();
      }}>{t('keyboard.back')}</button>}
      <label className="keyboard-search">
        <Icon name="search" />
        <span className="sr-only">{prompt}</span>
        <input ref={input} type="search" role="combobox" data-keyboard-focus maxLength={180} placeholder={prompt} value={query}
          aria-autocomplete="list" aria-expanded={!!results.length} aria-controls={results.length ? listId : undefined} aria-activedescendant={selected ? optionId(chosen) : undefined}
          onChange={event => {
            const value = event.target.value;
            if (canFindWork && !findWork && value.startsWith('/')) showWork(value.slice(1));
            else update(value);
          }} onKeyDown={event => onSearchKey(event, close)} />
      </label>
      {findWork && <div className="keyboard-scopes" role="group" aria-label={t('keyboard.issueResults')}>
        {(Object.keys(workCategories) as WorkCategory[]).filter(category => work.enabled[category]).map(category => (
          <button key={category} className="btn" type="button" aria-pressed={work.category === category}
            onClick={() => chooseCategory(category)}>{t(workCategories[category])}</button>
        ))}
      </div>}
    </div>
    <div className="keyboard-results">
      {results.length > 0 && <ul role="listbox" id={listId} tabIndex={-1} aria-label={t(findWork ? 'keyboard.issueResults' : 'keyboard.commandResults')}
        aria-busy={findWork && work.busy ? true : undefined}>
        {results.map((entry, index) => <li role="option" key={entry.id} id={optionId(index)} aria-selected={index === chosen}
          onPointerMove={() => setActive(entry.id)} onMouseDown={event => event.preventDefault()} onClick={() => choose(entry, close)}>
          <span>{entry.label}</span>
          {entry.keys && (preferences.enabled || usesModifier(entry.keys) || entry.id === 'find-work') && <Keycaps keys={entry.keys} />}
          {entry.id === 'find-work' && <Icon name="chevron" />}
        </li>)}
      </ul>}
      {findWork && <Notice error={work.error} />}
      {!results.length && !work.error && <p className="keyboard-empty" role="status">{
        t(work.busy ? 'workspace.loading' : findWork && work.category === 'issues' && !query.trim() ? 'keyboard.issueHint'
          : operations && !query ? 'keyboard.noOperations' : 'keyboard.noResults')
      }</p>}
      {findWork && work.more && <button className="text-btn keyboard-more" type="button" disabled={work.busy}
        onClick={work.more}>{t('workspace.more')}</button>}
    </div>
    <footer className="keyboard-footer">
      <span><kbd aria-hidden="true">{symbols.up}</kbd><kbd aria-hidden="true">{symbols.down}</kbd>
        <span className="sr-only">{t('keyboard.keyArrow', {direction:t('keyboard.up')})}
          {symbols.separator}{t('keyboard.keyArrow', {direction:t('keyboard.down')})}</span>{t('keyboard.select')}</span>
      <span><kbd aria-hidden="true">{symbols.enter}</kbd><span className="sr-only">{t('keyboard.enter')}</span>{t('keyboard.open')}</span>
    </footer>
  </>}</CommandDialog>;
}
