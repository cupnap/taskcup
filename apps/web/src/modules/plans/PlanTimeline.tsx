import {useState} from 'react';
import type {PlanDependency, PlanRelease, PlanViewSettings, PlanWorkItem, TimelineSnapshot} from '@taskcup/shared';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {zonedDateTime} from '../../ui/DateTimeInput';
import {useSiteFeature} from '../admin-settings/presentation';
import {IssueDialog} from '../issues/common';
import {TimelineGantt} from '../timeline/Gantt';
import {TimelinePeriod, TimelineScaleControl} from '../timeline/TimelineControls';
import {shiftTimelineWindow, timelineToday, timelineWindow, type TimelineScale} from '../timeline/calendar';
import {downloadTimelineImage, timelineImage} from '../timeline/export';
import {DependencyView, WorkEmpty} from './WorkViews';
import {planChartData, planImageWindow, planTimelineBounds, planTimelineScale} from './work-presentation';

export function PlanTimeline({items,links,releases,settings,editing,ready,onEdit,onCreateChild}: {
  items: PlanWorkItem[]; links: PlanDependency[]; releases: readonly PlanRelease[];
  settings: PlanViewSettings; editing: boolean; ready: boolean;
  onEdit: (item:PlanWorkItem, dates?:PlanWorkItem['targetDates']) => void;
  onCreateChild?: (item:PlanWorkItem) => void;
}) {
  const text = useText();
  const {user} = useSession();
  const subtasks = useSiteFeature('subtasks');
  const today = zonedDateTime(new Date().toISOString(),user?.timeZone ?? 'UTC').day;
  const [anchor,setAnchor] = useState<string>();
  const [scale,setScale] = useState<TimelineScale>();
  const [focusToken,setFocusToken] = useState(0);
  const [collapsed,setCollapsed] = useState(new Set<string>());
  const [selection,setSelection] = useState<PlanDependency[]>();
  const bounds = planTimelineBounds(items,settings.rollups);
  const first = bounds.first ?? today;
  const last = bounds.last ?? first;
  const current = scale ?? planTimelineScale(first,last);
  const focus = anchor ?? (first <= today && today <= last ? today : first);
  const range = timelineWindow(focus,current);
  const chart = planChartData({items,links,releases,settings,text,editable:editing,
    color:tone => tone ? `var(--plans-tone-${tone})` : null});

  function selectLinks(selected: readonly TimelineSnapshot['dependencies'][number][]) {
    const conflicts = new Map(selected.map(({id,conflict}) => [id,conflict]));
    setSelection(links.filter(({id}) => conflicts.has(id)).map(link => ({...link,conflict:conflicts.get(link.id)!})));
  }

  if (!ready) return null;
  if (!items.length) return <WorkEmpty/>;
  return <>
    <div className="timeline-toolbar plans-period-toolbar" role="group" aria-label={text.t('timeline.toolbar')}>
      <TimelinePeriod {...range} shift={direction => setAnchor(shiftTimelineWindow(focus,current,direction))}
        focusToday={() => {setAnchor(today);setFocusToken(value => value + 1);}}/>
      <TimelineScaleControl scale={current} change={setScale}/>
    </div>
    <TimelineGantt {...chart} {...range} today={today} scale={current} collapsed={collapsed}
      focusDate={focus} focusTodayToken={focusToken}
      onToggle={id => setCollapsed(previous => {
        const next = new Set(previous);
        if (!next.delete(id)) next.add(id);
        return next;
      })}
      onEditDates={(row,dates) => onEdit(row.item,dates ? {start:dates.startDate,end:dates.dueDate} : undefined)}
      onCreateChild={onCreateChild && (row => onCreateChild(row.item))}
      canCreateChild={row => row.hierarchyLevel > 0 || (row.hierarchyLevel === 0 && subtasks)}
      onDependency={link => selectLinks([link])}
      onCollapsedDependencies={(_row,selected) => selectLinks(selected)}/>
    {selection && <IssueDialog title={text.t('plans.dependencies')} close={() => setSelection(undefined)}>
      <DependencyView rows={selection}/>
    </IssueDialog>}
  </>;
}

export async function exportTimeline(name: string, items: PlanWorkItem[], settings: PlanViewSettings,
  text: ReturnType<typeof useText>, links: PlanDependency[], releases: readonly PlanRelease[],
) {
  const {t,locale} = text;
  const theme = getComputedStyle(document.querySelector('.plans-page') ?? document.documentElement);
  const chart = planChartData({items,links,releases,settings,text,editable:false,
    color:tone => tone ? theme.getPropertyValue(`--plans-tone-${tone}`).trim() : null});
  const image = await timelineImage({...chart,...planImageWindow(items,settings.rollups,timelineToday())},locale,{
    title:name,work:t('plans.workItem'),today:t('timeline.chart.today'),sprint:t('timeline.chart.sprint'),
    release:t('timeline.chart.release'), quarter: fields => t('timeline.quarter', fields),
  });
  downloadTimelineImage(image,'plan-timeline.png');
}
