import {lazy, Suspense, useLayoutEffect, useRef, useState} from 'react';
import type {BulkSelection, BulkTask} from '@taskcup/shared';
import {useText} from '../../i18n';
import {useDemoMode} from '../demo/Demo';
import {useSession} from '../../session';
import {Loading} from '../../ui/components';
import {Icon} from '../../ui/icon';
import {IssueDialog} from '../issues/common';
import {BulkTaskReport} from './Task';

const BulkWizard = lazy(() => import('./Wizard'));

export const bulkSelectionLimit = 1000;
type Selectable = {id:string;key:string};
type Matching = {count:number;selection:BulkSelection};

export function useCanBulk() {
  const {user} = useSession();
  return !useDemoMode() && !!user?.actions?.includes('bulk.change') && user.actions.includes('permission-directory.bulk.change');
}

export function useBulkSelection(scope:string, loaded:readonly Selectable[]) {
  const [stored,setStored] = useState<{scope:string;ids:Set<string>}>(() => ({scope,ids:new Set()}));
  const selected = stored.scope === scope ? stored.ids : new Set<string>();
  const previous = useRef<{scope:string;id:string}|undefined>(undefined);
  const set = (ids:Set<string>) => setStored({scope,ids});
  function toggle(issue:Selectable, checked:boolean, range:boolean) {
    const previousId = previous.current?.scope === scope ? previous.current.id : undefined;
    const begin = loaded.findIndex(({id}) => id === previousId);
    const end = loaded.findIndex(({id}) => id === issue.id);
    const targets = range && begin >= 0 && end >= 0 ? loaded.slice(Math.min(begin,end),Math.max(begin,end)+1) : [issue];
    const next = new Set(selected);
    for (const {id} of targets) {
      if (!checked) next.delete(id);
      else if (next.size < bulkSelectionLimit) next.add(id);
    }
    previous.current = {scope,id:issue.id};
    set(next);
  }
  function toggleLoaded(checked:boolean) {
    const next = new Set(selected);
    for (const {id} of loaded) {
      if (!checked) next.delete(id);
      else if (next.size < bulkSelectionLimit) next.add(id);
    }
    set(next);
  }
  return {selected,toggle,toggleLoaded,clear:() => set(new Set())};
}

export function BulkSelectAll({loaded,selected,change}: {
  loaded:readonly Selectable[];selected:ReadonlySet<string>;change:(checked:boolean)=>void;
}) {
  const {t} = useText();
  const ref = useRef<HTMLInputElement>(null);
  const all = loaded.length > 0 && loaded.every(({id}) => selected.has(id));
  const partial = !all && loaded.some(({id}) => selected.has(id));
  useLayoutEffect(() => {if (ref.current) ref.current.indeterminate = partial;},[partial]);
  return <input className="bulk-checkbox" type="checkbox" ref={ref} checked={all} disabled={!loaded.length}
    aria-label={t('bulk.selectLoaded')} onChange={event => change(event.currentTarget.checked)} />;
}

export function BulkSelectIssue({issue, selected, change}: {
  issue:Selectable;selected:ReadonlySet<string>;change:(issue:Selectable,checked:boolean,range:boolean)=>void;
}) {
  const {t} = useText();
  const checked = selected.has(issue.id);
  return <input className="bulk-checkbox" type="checkbox" aria-label={t('bulk.select',{key:issue.key})} checked={checked}
    disabled={!checked && selected.size >= bulkSelectionLimit}
    onChange={event => change(issue,event.currentTarget.checked,event.nativeEvent instanceof MouseEvent && event.nativeEvent.shiftKey)} />;
}

export function BulkEntry({enabled, ids, matching, clear, complete, showCount=true}: {
  enabled:boolean;ids:readonly string[];matching?:Matching;clear?:()=>void;complete:()=>void;showCount?:boolean;
}) {
  const {t,number} = useText();
  const [selection,setSelection] = useState<BulkSelection>();
  const [recent,setRecent] = useState<BulkTask>();
  const [report,setReport] = useState(false);
  const completedId = useRef<string|undefined>(undefined);
  const previous = useRef<HTMLElement | null>(null);
  const recentButton = useRef<HTMLButtonElement>(null);
  function open(value:BulkSelection, button:HTMLElement) {
    previous.current = button;
    setSelection(value);
  }
  function close() {
    setSelection(undefined);
    setReport(false);
    window.requestAnimationFrame(() => {
      if (previous.current?.isConnected) previous.current.focus();
      else recentButton.current?.focus();
    });
  }
  if (!enabled) return null;
  return <>
    {(ids.length > 0 || !!matching?.count || recent) && <div className="bulk-entry">
      {ids.length > 0 ? <>
        {showCount && <strong role="status">{t('bulk.selected',{count:number(ids.length)})}</strong>}
        <button type="button" className="btn" aria-haspopup="dialog" onClick={event => open({issues:[...ids]},event.currentTarget)}>
          <Icon name="checkSquare" />{t('bulk.title')}
        </button>
        {clear && <button type="button" className="text-btn" onClick={clear}>{t('bulk.clear')}</button>}
      </> : matching && matching.count > 0 && <button type="button" className="btn" aria-haspopup="dialog"
        disabled={matching.count > bulkSelectionLimit}
        title={matching.count > bulkSelectionLimit ? t('bulk.selectLimit',{count:number(bulkSelectionLimit)}) : undefined}
        onClick={event => open(matching.selection,event.currentTarget)}>
        <Icon name="checkSquare" />{t('bulk.allMatches',{count:number(matching.count)})}
      </button>}
      {recent && <button ref={recentButton} type="button" className="btn" aria-haspopup="dialog" onClick={event => {
        previous.current = event.currentTarget;
        setReport(true);
      }}><Icon name="clock" />{t('bulk.recent')}</button>}
    </div>}
    {selection && <Suspense fallback={<IssueDialog title={t('bulk.title')} close={close}><Loading /></IssueDialog>}>
      <BulkWizard selection={selection} close={close} submitted={task => {
        setRecent(task);
        setSelection(undefined);
        setReport(true);
      }}/>
    </Suspense>}
    {report && recent && <IssueDialog title={t('bulk.status')} close={close}>
      <BulkTaskReport key={recent.id} id={recent.id} initial={recent} complete={() => {
        if (completedId.current === recent.id) return;
        completedId.current = recent.id;
        complete();
      }} close={close} />
    </IssueDialog>}
  </>;
}
