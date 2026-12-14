import {useState, type CSSProperties} from 'react';
import {Link} from 'react-router-dom';
import {planGroupingSchema, type PlanDependency, type PlanGrouping, type PlanViewSettings, type PlanWorkItem, type PlanWorkSummary} from '@taskcup/shared';
import {useText, type MessageKey} from '../../i18n';
import {EmptyState} from '../../ui/components';
import {Icon} from '../../ui/icon';
import {issuePage} from '../issues/api';
import {draftLabel, planDateRange, planTone, planWorkGroups} from './work-presentation';

export type WorkSort = {key:'key'|'title'|'targetStart'|'targetEnd'|'estimate'|'status';direction:'asc'|'desc'};
export type GroupingField = {id:PlanGrouping;name:string};
type WorkProps = {
  items: PlanWorkItem[];
  settings: PlanViewSettings;
  editing: boolean;
  onEdit: (item: PlanWorkItem) => void;
  sort?: WorkSort;
  onSort: (key:WorkSort['key']) => void;
};

type TreeRow = {item: PlanWorkItem; depth: number; children: boolean};
function tree(work: PlanWorkItem[], collapsed: Set<string>): TreeRow[] {
  const ids = new Set(work.map(item => item.id));
  const children = new Map<string | null,PlanWorkItem[]>();
  for (const item of work) {
    const parent = item.parentId && ids.has(item.parentId) ? item.parentId : null;
    const list = children.get(parent) ?? [];
    list.push(item);
    children.set(parent,list);
  }
  const result: TreeRow[] = [];
  const visited = new Set<string>();
  const pending = [...(children.get(null) ?? [])].reverse().map(item => ({item,depth:0}));
  while (pending.length) {
    const entry = pending.pop()!;
    if (visited.has(entry.item.id)) continue;
    const nested = children.get(entry.item.id) ?? [];
    result.push({...entry,children:!!nested.length});
    visited.add(entry.item.id);
    if (!collapsed.has(entry.item.id)) for (let i = nested.length - 1; i >= 0; i--)
      pending.push({item:nested[i]!,depth:entry.depth + 1});
  }
  return result;
}

const titleFor: Record<Exclude<PlanGrouping, `cf[${string}]`>, MessageKey> = {
  none:'plans.none', project:'plans.project', team:'plans.team', sprint:'plans.sprint', release:'plans.release',
  assignee:'plans.assignee', status:'plans.status', type:'plans.type', priority:'plans.priority',
  component:'plans.component', labels:'plans.labels', hierarchy:'plans.hierarchy',
};

export function WorkControls({value, change, term, setTerm, fields}: {
  value: PlanViewSettings; change: (settings: PlanViewSettings) => void;
  term: string; setTerm: (term: string) => void;
  fields: GroupingField[];
}) {
  const {t} = useText();
  return <div className="plans-view-controls">
    <label className="plans-view-search"><Icon name="search"/><input type="search" placeholder={t('plans.textFilter')}
      aria-label={t('plans.textFilter')} value={term} onChange={({target}) => setTerm(target.value)}/></label>
    {(['groupBy','colorBy'] as const).map(key => <label key={key}>{t(`plans.${key}`)}
      <select aria-label={t(`plans.${key}`)} value={value[key]} onChange={({target}) => {
        const next = planGroupingSchema.safeParse(target.value);
        if (next.success) change({...value,[key]:next.data});
      }}>
        {Object.entries(titleFor).map(([item,title]) => <option key={item} value={item}>{t(title)}</option>)}
        {fields.map(({id,name}) => <option key={id} value={id}>{name}</option>)}
        {value[key].startsWith('cf[') && !fields.some(field => field.id === value[key]) &&
          <option disabled value={value[key]}>{t('plans.unavailableGrouping')}</option>}
      </select>
    </label>)}
    <label className="plans-check"><input type="checkbox" checked={value.rollups}
      onChange={({target}) => change({...value,rollups:target.checked})}/><span>{t('plans.rollups')}</span></label>
    <label className="plans-check"><input type="checkbox" checked={value.showCompleted}
      onChange={({target}) => change({...value,showCompleted:target.checked})}/><span>{t('plans.showCompleted')}</span></label>
  </div>;
}

export function WorkEmpty() {
  const {t} = useText();
  return <EmptyState icon="calendar" title={t('plans.noWork')} hint={t('plans.noWorkHelp')}/>;
}

function WorkIdentity({row, collapsed, toggle, colorBy}: {
  row: TreeRow; collapsed: boolean; toggle: () => void; colorBy: PlanGrouping;
}) {
  const {t} = useText();
  const {item, depth, children} = row;
  const isNew = item.draftKind === 'create';
  const badge = draftLabel(item,t);
  return <div className="plans-work-identity" style={{'--plans-depth':Math.min(depth,5)} as CSSProperties}>
    {children
      ? <button className="icon-btn plans-tree-toggle" type="button" onClick={toggle} aria-expanded={!collapsed}
        aria-label={t(collapsed ? 'plans.expand' : 'plans.collapse',{name:item.key})}><Icon name={collapsed ? 'chevron' : 'down'}/></button>
      : <span className="plans-tree-placeholder"><Icon name={item.level > 0 ? 'layers' : 'checkSquare'}/></span>}
    {isNew ? <span className="plans-work-link" title={item.title}>
      <span className="plans-work-key">{badge}</span><span className="plans-work-title">{item.title}</span>
    </span> : <Link to={issuePage(item.key)} className="plans-work-link" title={item.title} data-tone={planTone(item,colorBy)}>
      <span className="plans-work-key"><bdi dir="ltr">{item.key}</bdi>{badge && <small className="plans-draft-label">{badge}</small>}</span>
      <span className="plans-work-title">{item.title}</span>
    </Link>}
  </div>;
}

function RowButton({item,onEdit}: Pick<WorkProps,'onEdit'> & {item:PlanWorkItem}) {
  const {t} = useText();
  return <button type="button" className="icon-btn" title={t('plans.editDates',{key:item.key})}
    aria-label={t('plans.editDates',{key:item.key})} onClick={() => onEdit(item)}><Icon name="calendar"/></button>;
}

function PlanDate({value}: {value: string | null}) {
  const {dateOnly,t} = useText();
  return value ? <time dateTime={value}>{dateOnly(value)}</time> : <span className="muted">{t('plans.emptyMark')}</span>;
}

export function WorkList({items,settings,editing,onEdit,sort,onSort}: WorkProps) {
  const {t,number,locale} = useText();
  const [collapsed,setCollapsed] = useState(new Set<string>());
  const groups = planWorkGroups(items,settings.groupBy,{t,locale});
  const renderRow = (row:TreeRow) => <WorkIdentity row={row} colorBy={settings.colorBy}
    collapsed={collapsed.has(row.item.id)} toggle={() => setCollapsed(old => {
      const next = new Set(old);
      if (next.has(row.item.id)) next.delete(row.item.id);
      else next.add(row.item.id);
      return next;
    })}/>;
  if (!items.length) return <WorkEmpty/>;
  return <div className="plans-scroll" tabIndex={0} role="region" aria-label={t('plans.list')}>
    <table className="plans-table plans-work-table">
      <thead><tr>{(['workItem','status','assignee','team','targetStart','targetEnd','estimate'] as const).map(label => {
        const key = label === 'workItem' ? 'key' : label === 'team' || label === 'assignee' ? undefined : label;
        return <th scope="col" key={label} aria-sort={key && sort?.key === key ? sort.direction === 'asc' ? 'ascending' : 'descending' : undefined}>
          {key ? <button type="button" className="plans-sort" onClick={() => onSort(key)}>
            {t(`plans.${label}`)}{sort?.key === key && <Icon name={sort.direction === 'asc' ? 'chevron' : 'down'}/>}
          </button> : t(`plans.${label}`)}
        </th>;
      })}{editing && <th scope="col" className="plans-desktop-edit"><span className="sr-only">{t('plans.targetDates')}</span></th>}</tr></thead>
      {groups.map(({id,label,items:group}) => <tbody key={id}>
        {settings.groupBy !== 'none' && <tr className="plans-group-heading"><th scope="rowgroup" colSpan={editing ? 8 : 7}>{label || t('plans.unspecified')}</th></tr>}
        {tree(group,collapsed).map(row => {
          const {item} = row;
          const dates = planDateRange(item,settings.rollups);
          const estimate = settings.rollups ? item.rolledUpEstimate : item.estimate;
          const seconds = settings.rollups ? item.rolledUpOriginalEstimate : item.originalEstimate;
          const estimateLabel = estimate == null ? null : t('plans.pointsAmount',{count:number(estimate)});
          const duration = seconds == null ? null : t('plans.hoursAmount',{count:number(seconds / 3600)});
          return <tr key={item.id}>
            <td><div className="plans-table-label">{renderRow(row)}
              {editing && item.canEdit && <span className="plans-mobile-edit"><RowButton item={item} onEdit={onEdit}/></span>}
            </div></td>
            <td><span className="issue-status" data-category={item.statusCategory}>{item.status}</span></td>
            <td>{item.assignee || t('plans.emptyMark')}</td><td>{item.team || t('plans.emptyMark')}</td>
            <td><PlanDate value={dates.start}/></td><td><PlanDate value={dates.end}/></td>
            <td>{estimateLabel && duration ? t('plans.detailLabel',{name:estimateLabel,detail:duration})
              : estimateLabel ?? duration ?? t('plans.emptyMark')}</td>
            {editing && <td className="plans-desktop-edit">{item.canEdit && <RowButton item={item} onEdit={onEdit}/>}</td>}
          </tr>;
        })}
      </tbody>)}
    </table>
  </div>;
}

export function DependencyView({rows}: {rows: PlanDependency[]}) {
  const {t} = useText();
  if (!rows.length) return <p className="plans-panel plans-empty-message">{t('plans.noDependencies')}</p>;
  return <div className="plans-scroll" tabIndex={0} role="region" aria-label={t('plans.dependencies')}>
    <table className="plans-table plans-dependencies">
      <thead><tr><th scope="col">{t('plans.blocker')}</th><th scope="col">{t('plans.blocked')}</th><th scope="col">{t('plans.status')}</th></tr></thead>
      <tbody>{rows.map(row => <tr key={row.id}>
        <td><Link dir="ltr" to={issuePage(row.fromKey)}>{row.fromKey}</Link><span className="plans-dependency-arrow"><Icon name="arrow"/></span></td>
        <td><Link dir="ltr" to={issuePage(row.toKey)}>{row.toKey}</Link></td>
        <td><span className={row.conflict ? 'plans-warning' : 'plans-okay'}>{row.conflict && <Icon name="warning"/>}
          {t(row.conflict ? 'plans.dependencyConflict' : 'plans.dependencyOkay')}</span></td>
      </tr>)}</tbody>
    </table>
  </div>;
}

export function SummaryView({summary}: {summary: PlanWorkSummary}) {
  const {t,number,locale} = useText();
  const stats = [
    ['total',summary.total], ['done',summary.done], ['scheduled',summary.scheduled],
    ['overdue',summary.overdue], ['blockedCount',summary.dependencyConflicts],
    ['warningParentDates',summary.parentDateConflicts ?? 0], ['warningSprintDates',summary.sprintDateConflicts ?? 0],
  ] as const;
  const progress = summary.total ? 100 * summary.done / summary.total : 0;
  const progressText = new Intl.NumberFormat(locale,{style:'percent',maximumFractionDigits:0}).format(progress / 100);
  return <>
    <dl className="plans-metrics">{stats.map(([key,count]) => <div key={key} className="plans-metric">
      <dt>{t(`plans.${key}`)}</dt><dd>{number(count)}</dd>
    </div>)}</dl>
    <div className="plans-panel plans-progress">
      <label htmlFor="plan-progress">{t('plans.progress')}</label>
      <progress id="plan-progress" max={100} value={progress}>{progressText}</progress>
      <span>{progressText}</span>
    </div>
  </>;
}

const warningText: Record<PlanWorkItem['warnings'][number],MessageKey> = {
  overdue:'plans.overdue', parentDates:'plans.warningParentDates', invalidDates:'plans.warningInvalidDates',
  sprintDates:'plans.warningSprintDates',
};

export function WarningList({summary,rows,capacityWarnings = []}: {summary?: PlanWorkSummary; rows: PlanWorkItem[]; capacityWarnings?: string[]}) {
  const {t,number} = useText();
  const items = rows.filter(row => row.warnings?.length);
  const counts = [
    ['overdue',summary?.overdue ?? 0], ['blockedCount',summary?.dependencyConflicts ?? 0],
    ['warningParentDates',summary?.parentDateConflicts ?? 0], ['warningSprintDates',summary?.sprintDateConflicts ?? 0],
    ['overload',capacityWarnings.length],
  ] as const;
  return <div className="stack">
    {counts.some(([,count]) => count > 0) ? <dl className="plans-warning-counts">{counts.filter(([,count]) => count > 0).map(([key,count]) =>
      <div key={key}><dt>{t(`plans.${key}`)}</dt><dd>{number(count)}</dd></div>)}</dl> : !items.length && <p>{t('plans.noWarnings')}</p>}
    {items.length > 0 && <ul className="plans-settings-rows">{items.map(item => <li key={item.id}>
      {item.draftKind === 'create' ? <span>{draftLabel(item,t)}</span> : <Link dir="ltr" to={issuePage(item.key)}>{item.key}</Link>}
      <span>{item.title}</span>
      <span className="plans-warning">{item.warnings.map(code => t(warningText[code])).join(' · ')}</span>
    </li>)}</ul>}
    {capacityWarnings.length > 0 && <ul>{capacityWarnings.map(value => <li key={value}>{value}</li>)}</ul>}
  </div>;
}
