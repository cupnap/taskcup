import type {Dispatch, SetStateAction} from 'react';
import {
  importJobInputSchema, importRemoteJobInputSchema, importRunInputSchema, importSavedMappingInputSchema, importSavedMappingUpdateSchema,
  type ImportField, type ImportJob, type ImportMapping, type ImportSavedMapping, type ImportSourceMatches,
} from '@taskcup/shared';
import {command, RequestError, send} from '../../client';
import type {useTask} from '../../ui/hooks';
import type {FocusTarget, useMappingDraft, useTrackedJob} from './page-state';
import type {RemoteSelection} from './RemoteSource';
import {maxJsonBytes} from './SavedMappings';

type Tracked = ReturnType<typeof useTrackedJob>;
type Columns = ImportMapping['columns'] | undefined;
type Context = Pick<Tracked,'source'|'setSource'|'jobPath'|'jobResource'|'setSnapshot'|'track'> & {
  path: string; task: ReturnType<typeof useTask>; runTask: ReturnType<typeof useTask>; draft: ReturnType<typeof useMappingDraft>;
  focus: (target: FocusTarget) => void; fields: readonly ImportField[]; isCsv: boolean; mapping?: ImportMapping;
  matchAction: ImportSourceMatches; createUsers: boolean; grantProjectRoles: boolean;
  setRemoteSelection: Dispatch<SetStateAction<RemoteSelection | undefined>>; setNormalizedAssignments: Dispatch<SetStateAction<Columns>>;
  setAppliedNormalized: Dispatch<SetStateAction<Columns>>; setConfirmRun: Dispatch<SetStateAction<boolean>>;
};

function checkBody(input: unknown) {
  if (new TextEncoder().encode(JSON.stringify(input)).byteLength > maxJsonBytes)
    throw new RequestError('IMPORT_FILE_TOO_LARGE',413);
}

// What the import page sends: dry runs of a file or a provider source, the run itself, cancellation and saved mappings.
export function importCommands(context: Context) {
  const {path,task,runTask,source,jobPath,jobResource,setSnapshot,track,draft,focus,fields,isCsv,mapping} = context;
  const {delimiter} = source;

  function apply(config: ImportMapping, saved?: ImportSavedMapping) {
    if (config.columns.some(column => !fields.some(field => field === column.field)))
      throw new RequestError('IMPORT_MAPPING_SCOPE',400);
    if (draft.inspected && config.delimiter === delimiter && config.columns.some(column => draft.inspected![column.index] !== column.header))
      throw new RequestError('IMPORT_MAPPING_MISMATCH',400);
    if (config.delimiter !== delimiter) draft.clearInspection();
    context.setSource(value => ({...value,delimiter:config.delimiter}));
    draft.setAssignments(config.columns);
    draft.setSelected(saved);
    draft.setName(saved?.name ?? '');
    if (jobPath) track();
    focus('mapping');
  }

  function previewed(job: ImportJob, normalizedMapping?: ImportMapping) {
    context.setNormalizedAssignments(undefined);
    context.setAppliedNormalized(normalizedMapping?.columns);
    setSnapshot(job);
    track(job.id);
    focus('progress');
  }

  function runPreview(file: File, inspect: boolean, normalizedMapping?: ImportMapping) {
    void task.run(async () => {
      if (!file.size) throw new RequestError('IMPORT_EMPTY_FILE',400);
      const config = importJobInputSchema.parse({
        ...source, mode:'preview', delimiter:isCsv ? delimiter : undefined, mapping:isCsv && !inspect ? mapping : normalizedMapping,
        createUsers:context.createUsers, grantProjectRoles:context.grantProjectRoles,
      });
      const body = new FormData();
      body.append('config',JSON.stringify(config));
      body.append('file',file);
      previewed(await command<ImportJob>(`${path}/jobs`,'POST',body),normalizedMapping);
    });
  }

  function runRemotePreview(selection: RemoteSelection, normalizedMapping?: ImportMapping) {
    void task.run(async () => {
      const job = await send<ImportJob>(`${path}/jobs/remote`,'POST',importRemoteJobInputSchema,{
        ...selection, options:{format:'json',mode:'preview',mapping:normalizedMapping},
      });
      context.setRemoteSelection(selection);
      previewed(job,normalizedMapping);
    });
  }

  function runImport() {
    if (!jobPath) return;
    void runTask.run(async () => {
      setSnapshot(await send<ImportJob>(`${jobPath}/run`,'POST',importRunInputSchema,{sourceMatches:context.matchAction}));
      jobResource.refresh();
      context.setConfirmRun(false);
      focus('progress');
    });
  }

  function cancelImport() {
    if (!jobPath) return;
    void task.run(async () => {
      setSnapshot(await command<ImportJob>(`${jobPath}/cancel`));
      jobResource.refresh();
      focus('progress');
    });
  }

  function save(config: ImportMapping) {
    void task.run(async () => {
      const input = {name:draft.name,mapping:config};
      checkBody(input);
      const selected = draft.selected;
      const saved = selected
        ? await send<ImportSavedMapping>(`${path}/mappings/${selected.id}`,'PUT',importSavedMappingUpdateSchema,{...input,version:selected.version})
        : await send<ImportSavedMapping>(`${path}/mappings`,'POST',importSavedMappingInputSchema,input);
      draft.setSelected(saved);
      draft.setName(saved.name);
      draft.listChanged();
    },'import.mappingSaved');
  }

  return {apply,runPreview,runRemotePreview,runImport,cancelImport,save};
}
