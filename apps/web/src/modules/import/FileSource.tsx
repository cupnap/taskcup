import type {ImportSettings} from '@taskcup/shared';
import {useText} from '../../i18n';
import {FilePicker} from '../../ui/FilePicker';
import {importFileMebibytes} from './Settings';
import {ImportSourceOptions, type SourceOptions} from './SourceOptions';

export function FileSource({source, file, system, settings, canCreateUsers, canGrantProjectRoles, disabled, change, choose, validate}: {
  source: SourceOptions; file?: File; system: boolean; settings?: ImportSettings; canCreateUsers: boolean; canGrantProjectRoles: boolean;
  disabled: boolean; change: (options: SourceOptions) => void; choose: (file?: File) => void; validate: (file: File) => void;
}) {
  const {t,number} = useText();
  const {format} = source;
  const isCsv = format === 'csv';
  return <>
    <ImportSourceOptions options={source} onChange={change} system={system}
      canCreateUsers={canCreateUsers} canGrantProjectRoles={canGrantProjectRoles} disabled={disabled} />
    <FilePicker label={t('import.dataFile')} testId="import-source-file" files={file ? [file] : []}
      accept={isCsv ? '.csv,text/csv' : format === 'json' ? '.json,application/json' : undefined} disabled={disabled}
      onFiles={([next]) => choose(next)} />
    {!!settings && <p className="muted">{t('import.fileHint',{size:number(importFileMebibytes(settings.maxFileBytes))})}</p>}
    {isCsv ? <p className="muted">{t('import.csvHint')}</p> : format === 'json' ? <JsonExample system={system} /> :
      <p className="muted">{t(`import.fileHint.${format}`)}</p>}
    <div className="button-row">
      <button type="button" className="btn primary" disabled={!file || disabled} onClick={() => {
        if (file) validate(file);
      }}>{t(isCsv ? 'import.inspect' : 'import.validate')}</button>
    </div>
  </>;
}

function JsonExample({system}: {system: boolean}) {
  const {t} = useText();
  const issues = [{title:t('import.sampleTitle'),sourceId:'delivery-1'}];
  const source = {id:'logistics-board'};
  const sample = system ? {source,projects:[{key:'DEMO',name:t('import.sampleProject'),issues}]} : {source,issues};
  return <details className="import-example">
    <summary>{t('import.jsonExample')}</summary>
    <p className="muted">{t(system ? 'import.systemJsonHint' : 'import.projectJsonHint')}</p>
    <p className="muted">{t('import.jsonSourceHint')}</p>
    <pre dir="ltr"><code>{JSON.stringify(sample,null,2)}</code></pre>
  </details>;
}
