import {useState} from 'react';
import type {ComponentOption, IssueComponent} from '@taskcup/shared';
import {useText} from '../../i18n';
import {useProjectEvents} from '../../realtime';
import {Input, Loading, Notice} from '../../ui/components';
import {usePages} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {useDelayed} from '../issues/api';
import {More} from '../issues/common';
import {componentPath} from './paths';
import './style.css';

const componentLimit = 100;

export function ComponentChips({items, remove}: {items: readonly IssueComponent[]; remove?: (id: string) => void}) {
  const {t} = useText();
  if (!items.length) return null;
  return <div className="component-chips">
    {items.map(item => <span key={item.id} className="component-chip" data-archived={item.archived}>
      <span>{item.name}</span>
      {item.archived && <small>{t('components.archived')}</small>}
      {remove && !item.archived && <button type="button" className="icon-btn component-chip-remove"
        onClick={() => remove(item.id)} aria-label={t('components.unselect', {name: item.name})}>
        <Icon name="close" />
      </button>}
    </span>)}
  </div>;
}

export function IssueComponentPicker({projectId, initial = [], initiallyOpen = false}: {
  projectId: string; initial?: readonly IssueComponent[]; initiallyOpen?: boolean;
}) {
  const {t} = useText();
  const [items, setItems] = useState(initial);
  const [expanded, setExpanded] = useState(initiallyOpen);
  const [search, setSearch] = useState('');
  const [version, setVersion] = useState(0);
  const q = useDelayed(search.trim());
  const path = componentPath(projectId);
  const options = path + '/options' + (q ? '?' + new URLSearchParams({q}) : '');
  const result = usePages<ComponentOption>(expanded ? options : null, version);
  const refresh = () => setVersion(n => n + 1);
  useProjectEvents(expanded ? projectId : undefined, event => {
    if (event.type === 'components.changed') refresh();
  });
  const ids = new Set(items.map(item => item.id));
  const full = ids.size >= componentLimit;
  function remove(id: string) {
    setItems(current => current.filter(item => item.id !== id));
  }
  return <fieldset className="component-picker">
    <legend className={initiallyOpen ? 'sr-only' : undefined}>{t('components.field')}</legend>
    <ComponentChips items={items} remove={remove} />
    <details open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary className="component-picker-summary">{t('components.picker')}</summary>
      {expanded && <div className="component-picker-content">
        <Input type="search" value={search} label={t('components.search')} maxLength={120}
          onKeyDown={event => {if (event.key === 'Enter') event.preventDefault();}}
          onChange={event => setSearch(event.currentTarget.value)} />
        {!result.loaded && !result.error && <Loading />}
        {result.loaded && !result.items.length && <p className="muted" role="status">
          {t(q ? 'components.pickerMissing' : 'components.pickerEmpty')}
        </p>}
        {!!result.items.length && <div className="component-picker-options">
          {result.items.map(item => <label key={item.id}>
            <input type="checkbox" checked={ids.has(item.id)} disabled={full && !ids.has(item.id)}
              onChange={event => {
                if (event.currentTarget.checked)
                  setItems(current => [...current, {id: item.id, name: item.name, archived: false}]);
                else remove(item.id);
              }} />
            <span>{item.name}</span>
          </label>)}
        </div>}
        {result.hasMore && <More busy={result.busy} more={result.more} />}
        {full && <p className="muted">{t('components.pickerLimit', {count: componentLimit})}</p>}
        <Notice error={result.error} />
      </div>}
    </details>
    {items.map(item => <input type="hidden" key={item.id} name="components" value={item.id} data-option-label={item.name} />)}
  </fieldset>;
}

export function readComponentSelection(form: FormData) {
  return form.getAll('components').filter((value): value is string => typeof value === 'string');
}
