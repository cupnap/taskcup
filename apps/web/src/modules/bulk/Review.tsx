import {useText} from '../../i18n';
import {screenFieldLabels} from '../screens/issue-ui';
import type {BulkFieldValues} from './Fields';

export type BulkReviewLine = {label:string;value:string};

export function optionText(form:HTMLFormElement,name:string) {
  const field = form.elements.namedItem(name);
  return field instanceof HTMLSelectElement ? field.selectedOptions[0]?.textContent : undefined;
}

export function summarizeFields(form:HTMLFormElement,fields:BulkFieldValues,{t,dateOnly}:ReturnType<typeof useText>) {
  const known = Object.entries(fields).flatMap(([key,value]) => {
    if (!Object.hasOwn(screenFieldLabels,key)) return [];
    const label = t(screenFieldLabels[key as keyof typeof screenFieldLabels]);
    let text = optionText(form,key) || t('bulk.replace');
    if (key === 'title' && typeof value === 'string') text = value;
    if (key === 'description' && typeof value === 'string') text = value.trim().slice(0,200) || t('issues.none');
    if (key === 'description' && typeof value === 'string' && value.trim().length > 200) text += '…';
    if (key === 'dueDate' && typeof value === 'string') text = dateOnly(value);
    if (key === 'labels' && Array.isArray(value)) text = value.join(', ') || t('issues.none');
    if (value === null) text = optionText(form,key) || t('issues.none');
    return [{label,value:text}];
  });
  if (fields.extensions) known.push({label:t('bulk.extraFields'),value:t('bulk.replace')});
  return known;
}

export function ReviewSettings({lines}: {lines:BulkReviewLine[]}) {
  if (!lines.length) return null;
  return <dl className="bulk-review-values">
    {lines.map(({label,value},index) => <div key={label+'-'+index}>
      <dt>{label}</dt><dd>{value}</dd>
    </div>)}
  </dl>;
}
