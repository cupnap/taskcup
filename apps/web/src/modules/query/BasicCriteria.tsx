import {useState} from 'react';
import {get} from '../../client';
import {useText, type MessageKey} from '../../i18n';
import {Notice} from '../../ui/components';
import {useResource, useTask} from '../../ui/hooks';

type Option = {value: string; label: string};
type Suggestions = {values: string[]; options?: Option[]; nextCursor: string | null};
function options(page?: Suggestions): Option[] {
  return page?.options ?? (page?.values ?? []).map(value => ({value, label: value}));
}

function CriteriaChoice({field, label, all, value, change}: {
  field: string;
  label: MessageKey;
  all: MessageKey;
  value: string;
  change: (value: string) => void;
}) {
  const {t} = useText();
  const path = '/query/suggestions?' + new URLSearchParams({field, limit: '100'});
  const suggestions = useResource<Suggestions>(path);
  const [extra, setExtra] = useState<{items: Option[]; cursor: string | null}>();
  const task = useTask();
  const cursor = extra ? extra.cursor : suggestions.data?.nextCursor;
  const items = [
    ...(field === 'assignee' ? [{value: 'unassigned', label: t('issues.unassigned')}] : []),
    ...options(suggestions.data),
    ...extra?.items ?? [],
  ];
  return (
    <div className="query-basic-choice">
      <label>
        <span className="sr-only">{t(label)}</span>
        <select value={value} onChange={event => change(event.target.value)}>
          <option value="">{t(all)}</option>
          {value && !items.some(item => item.value === value) && <option value={value}>{t(label)}</option>}
          {items.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
        </select>
      </label>
      {cursor && (
        <button type="button" className="text-btn" aria-label={t('query.moreCriteria', {name: t(label)})}
          disabled={task.busy} onClick={() => void task.run(async () => {
            const page = await get<Suggestions>(path + '&' + new URLSearchParams({cursor}));
            setExtra(current => ({items: [...current?.items ?? [], ...options(page)], cursor: page.nextCursor}));
          })}>
          {t('workspace.more')}
        </button>
      )}
      <Notice error={suggestions.error ?? task.error} />
    </div>
  );
}

const fields = [
  {key: 'statusId', field: 'status', label: 'issues.field.status', all: 'issues.anyStatus'},
  {key: 'assigneeId', field: 'assignee', label: 'issues.field.assignee', all: 'issues.anyAssignee'},
  {key: 'typeId', field: 'type', label: 'issues.field.type', all: 'issues.anyType'},
  {key: 'priorityId', field: 'priority', label: 'issues.field.priority', all: 'issues.anyPriority'},
] as const;

export function BasicCriteria({params, update, clear}: {
  params: URLSearchParams;
  update: (key: string, value: string) => void;
  clear?: () => void;
}) {
  const {t} = useText();
  return (
    <div className="issue-filters query-basic" role="group" aria-label={t('issues.filters')}>
      <label className="issue-filter-text">
        <span className="sr-only">{t('issues.filterText')}</span>
        <input type="search" value={params.get('q') ?? ''} maxLength={254} placeholder={t('issues.filterText')}
          onChange={event => update('q', event.target.value)} />
      </label>
      {fields.map(({key, field, label, all}) => <CriteriaChoice key={key} field={field} label={label} all={all}
        value={params.get(key) ?? ''} change={value => update(key, value)} />)}
      <label>
        <span className="sr-only">{t('issues.filterLabel')}</span>
        <input maxLength={64} value={params.get('label') ?? ''} placeholder={t('issues.filterLabel')}
          onChange={event => update('label', event.target.value)} />
      </label>
      {clear && <button className="text-btn" type="button" onClick={clear}>{t('issues.resetFilters')}</button>}
    </div>
  );
}
