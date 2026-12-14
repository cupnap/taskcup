import {useState, type ElementType, type RefObject} from 'react';
import {importMappingSchema, type ImportMapping, type ImportSavedMapping} from '@taskcup/shared';
import {command, RequestError} from '../../client';
import {useText} from '../../i18n';
import {FilePicker} from '../../ui/FilePicker';
import {Loading, Notice} from '../../ui/components';
import {usePages, useTask} from '../../ui/hooks';
import {Dialog} from '../issue-config/controls';

export const maxJsonBytes = 100 * 1024;
type Load = () => Promise<{mapping: ImportMapping; saved?: ImportSavedMapping}>;

async function readText(file: File, maxBytes: number) {
  if (file.size > maxBytes) throw new RequestError('IMPORT_FILE_TOO_LARGE',413);
  const bytes = await file.arrayBuffer();
  try {
    return new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  } catch {
    throw new RequestError('IMPORT_INVALID_ENCODING',400);
  }
}

async function mappingFile(file: File) {
  const text = await readText(file,maxJsonBytes);
  let json: unknown;
  try {
    json = JSON.parse(text) as unknown;
  } catch {
    throw new RequestError('IMPORT_INVALID_JSON',400);
  }
  const parsed = importMappingSchema.safeParse(json);
  if (!parsed.success) throw new RequestError('IMPORT_INVALID_JSON',400);
  return {mapping:parsed.data};
}

// Stays mounted while another method or format is chosen, so the loaded list and its pages survive the round trip.
export function SavedMappings({path, id, visible, Heading, headingRef, canSave, busy, version, apply, deleted}: {
  path: string; id: string; visible: boolean; Heading: ElementType; headingRef: RefObject<HTMLHeadingElement | null>; canSave: boolean;
  busy: boolean; version: number; apply: (load: Load) => void; deleted: (saved: ImportSavedMapping) => void;
}) {
  const {t} = useText();
  const [opened,setOpened] = useState(visible);
  if (visible && !opened) setOpened(true);
  const list = usePages<ImportSavedMapping>(opened ? `${path}/mappings` : null,version);
  const [deleting,setDeleting] = useState<ImportSavedMapping>();
  return <><section className="panel import-card import-library" aria-labelledby={id} hidden={!visible}>
    <Heading id={id} tabIndex={-1} ref={headingRef}>{t('import.savedMappings')}</Heading>
    <p className="muted">{t('import.savedHint')}</p>
    {!canSave && <p className="muted">{t('import.archivedMappingHint')}</p>}
    <Notice error={list.error} />
    {!list.loaded && !list.error && <Loading />}
    {list.loaded && !list.items.length && <p className="import-empty">{t('import.savedEmpty')}</p>}
    {!!list.items.length && <ul className="import-saved-list">
      {list.items.map(saved => <li key={saved.id}>
        <strong>{saved.name}</strong>
        <div className="button-row">
          <button type="button" className="text-btn" disabled={busy} onClick={() => {
            apply(async () => ({mapping:saved.mapping,saved}));
          }}>{t('import.apply')}</button>
          {canSave && <button type="button" className="text-btn danger" disabled={busy}
            onClick={() => setDeleting(saved)}>{t('import.deleteMapping')}</button>}
        </div>
      </li>)}
    </ul>}
    {list.hasMore && <button className="btn" type="button" onClick={list.more} disabled={list.busy}>{t('import.moreMappings')}</button>}
    <details className="import-mapping-upload">
      <summary>{t('import.mappingFileSection')}</summary>
      <FilePicker label={t('import.mappingFile')} testId="import-mapping-file" accept=".json,application/json" disabled={busy}
        onFiles={([configFile]) => {
          if (configFile) apply(() => mappingFile(configFile));
        }} />
    </details>
  </section>
  {deleting && <DeleteMapping path={path} saved={deleting} close={() => setDeleting(undefined)} deleted={() => {
    setDeleting(undefined);
    deleted(deleting);
  }} />}
  </>;
}

function DeleteMapping({path,saved,close,deleted}: {
  path: string; saved: ImportSavedMapping; close: () => void; deleted: () => void;
}) {
  const {t} = useText();
  const task = useTask();
  return <Dialog title={t('import.deleteMapping')} busy={task.busy} close={close}>
    <div className="stack">
      <p>{t('import.deleteConfirmation',{name:saved.name})}</p>
      <Notice error={task.error} />
      <div className="button-row">
        <button className="btn" type="button" onClick={close} disabled={task.busy} data-initial-focus>{t('workspace.cancel')}</button>
        <button className="btn danger" type="button" disabled={task.busy} onClick={() => {
          void task.run(async () => {
            await command<void>(`${path}/mappings/${saved.id}?` + new URLSearchParams({version:String(saved.version)}),'DELETE');
            deleted();
          });
        }}>{t('import.deleteMapping')}</button>
      </div>
    </div>
  </Dialog>;
}
