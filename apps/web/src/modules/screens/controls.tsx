import { useText } from '../../i18n';
import { Field, Notice } from '../../ui/components';
import { Icon } from '../../ui/icon';
import {screenFieldLabels} from './issue-ui';

export type Choice = {id: string; name: string};
export type ChoicePage = {
  items: Choice[];
  hasMore: boolean;
  busy: boolean;
  error?: string;
  more: () => void;
};

export function MoreChoices({choices}: {choices: ChoicePage}) {
  const {t} = useText();
  return <>
    <Notice error={choices.error} />
    {choices.hasMore && <button type="button" className="text-btn" disabled={choices.busy} onClick={choices.more}>
      {t('screens.moreChoices')}
    </button>}
  </>;
}
export function ChoiceSelect({label, value, placeholder, choices, fallback, change, required, disabled}: {
  label: string;
  value: string;
  placeholder: string;
  choices: readonly Choice[];
  fallback: string;
  change: (value: string) => void;
  required?: boolean;
  disabled?: boolean;
}) {
  return <Field label={label}>
    <select value={value} required={required} disabled={disabled} onChange={event => change(event.target.value)}>
      <option value="">{placeholder}</option>
      {value && !choices.some(choice => choice.id === value) && <option value={value}>{fallback}</option>}
      {choices.map(choice => <option value={choice.id} key={choice.id}>{choice.name}</option>)}
    </select>
  </Field>;
}

export function OrderButtons({name, before, after, disabled}: {
  name: string; before?: () => void; after?: () => void; disabled?: boolean;
}) {
  const {t} = useText();
  return <div className="screen-order">
    <button type="button" className="icon-btn screen-up" disabled={disabled || !before}
      aria-label={t('screens.moveUp', {name})} onClick={before}><Icon name="down" /></button>
    <button type="button" className="icon-btn" disabled={disabled || !after}
      aria-label={t('screens.moveDown', {name})} onClick={after}><Icon name="down" /></button>
  </div>;
}

export function reorder<T>(items: readonly T[], from: number, to: number): T[] {
  const next = [...items];
  const [moved] = next.splice(from, 1);
  if (moved !== undefined) next.splice(to, 0, moved);
  return next;
}


export function useScreenLabels() {
  const {t} = useText();
  return (id: string, choices: readonly Choice[]) =>
    Object.hasOwn(screenFieldLabels, id) ? t(screenFieldLabels[id as keyof typeof screenFieldLabels])
      : choices.find(choice => choice.id === id)?.name ?? t('screens.fieldsUnavailable');
}
