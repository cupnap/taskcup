import {useEffect, useRef, useState} from 'react';
import {useSearchParams} from 'react-router-dom';
import {idSchema, importFileFormatSchema, type ImportJob, type ImportMapping, type ImportSavedMapping, type ImportSettings} from '@taskcup/shared';
import {useResource} from '../../ui/hooks';
import {importJobFinished} from './Progress';
import {defaultSourceOptions} from './SourceOptions';

export type FocusTarget = 'mapping' | 'results' | 'saved' | 'progress';
const jobPolling = {interval:1000, until:(job: ImportJob | undefined) => !job || importJobFinished(job)};

// The job in the address, its method and file format, and the latest state of the job seen by this page.
export function useTrackedJob(path: string, system: boolean) {
  const [search,setSearch] = useSearchParams();
  const jobId = idSchema.safeParse(search.get('job'));
  const [remote,setRemote] = useState(() => jobId.success && search.get('method') === 'api');
  const [source,setSource] = useState(() => {
    const linkedFormat = importFileFormatSchema.safeParse(search.get('format'));
    return jobId.success && linkedFormat.success && (!system || linkedFormat.data === 'csv' || linkedFormat.data === 'json')
      ? {...defaultSourceOptions,format:linkedFormat.data} : defaultSourceOptions;
  });
  const [snapshot,setSnapshot] = useState<ImportJob>();
  const jobPath = jobId.success ? `${path}/jobs/${jobId.data}` : null;
  const jobResource = useResource<ImportJob>(jobPath,jobPolling);
  const denied = jobResource.error === 'NOT_FOUND' || jobResource.error === 'FORBIDDEN' || jobResource.error === 'UNAUTHENTICATED';
  const job = !denied && jobId.success && snapshot?.id === jobId.data ? snapshot : undefined;

  useEffect(() => {
    if (jobResource.data) setSnapshot(jobResource.data);
  },[jobResource.data]);

  function track(id?: string) {
    setSearch(current => {
      const next = new URLSearchParams(current);
      if (id) {
        next.set('job',id);
        if (remote) next.set('method','api');
        else next.set('format',source.format);
      } else {
        next.delete('job');
        next.delete('format');
        next.delete('method');
      }
      return next;
    },{replace:true,preventScrollReset:true});
  }

  return {remote,setRemote,source,setSource,jobPath,jobResource,job,setSnapshot,track};
}

export function useFocusTargets() {
  const [focus,setFocus] = useState<FocusTarget>();
  const mapping = useRef<HTMLHeadingElement>(null);
  const results = useRef<HTMLHeadingElement>(null);
  const saved = useRef<HTMLHeadingElement>(null);
  const progress = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!focus) return;
    ({mapping,results,saved,progress})[focus].current?.focus();
    setFocus(undefined);
  },[focus]);
  return {refs:{mapping,results,saved,progress},focus:setFocus};
}

// The CSV columns found in the file and the mapping being edited or saved.
export function useMappingDraft() {
  const [inspected,setInspected] = useState<string[]>();
  const [sourceValues,setSourceValues] = useState<ImportJob['sourceValues']>([]);
  const [assignments,setAssignments] = useState<ImportMapping['columns']>([]);
  const [selected,setSelected] = useState<ImportSavedMapping>();
  const [name,setName] = useState('');
  const [listVersion,setListVersion] = useState(0);
  return {
    inspected,setInspected,sourceValues,setSourceValues,assignments,setAssignments,selected,setSelected,name,setName,listVersion,
    clearInspection() {
      setInspected(undefined);
      setSourceValues([]);
    },
    forget() {
      setSelected(undefined);
      setName('');
    },
    listChanged() { setListVersion(value => value+1); },
  };
}

// A finished dry run moves focus to its results; a CSV inspection shows the columns and keeps the assignments that still match.
export function useReadyJob(job: ImportJob | undefined, draft: ReturnType<typeof useMappingDraft>, focus: (target: FocusTarget) => void) {
  const handled = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (job?.state !== 'ready' || !job.report || handled.current === job.id) return;
    handled.current = job.id;
    if (job.report.valid !== null) {
      focus('results');
      return;
    }
    const {columns} = job.report;
    const kept = draft.assignments.filter(column => columns[column.index] === column.header);
    draft.setInspected(columns);
    draft.setSourceValues(job.sourceValues);
    draft.setAssignments(kept);
    if (kept.length !== draft.assignments.length) draft.forget();
    focus('mapping');
  },[job,draft.assignments]);
}

// Instance import settings: a just saved version wins over an older fetched one.
export function useImportSettings(system: boolean, mayCreateUsers: boolean) {
  const [saved,setSaved] = useState<ImportSettings>();
  const resource = useResource<ImportSettings>(system ? '/imports/settings' : null);
  const fetched = resource.data;
  const settings = saved && saved.version > (fetched?.version ?? 0) ? saved : fetched;
  return {resource,settings,setSaved,canCreateUsers:mayCreateUsers && !!settings?.allowUserCreation,
    canGrantProjectRoles:system && !!settings?.allowProjectRoleGrants};
}
