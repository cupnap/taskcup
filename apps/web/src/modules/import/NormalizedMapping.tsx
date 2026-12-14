import {importMappingSchema, type ImportField, type ImportJob, type ImportMapping} from '@taskcup/shared';
import {useText} from '../../i18n';
import {MappingEditor} from './MappingEditor';

type Column = {index: number; header: string; field: ImportField};

export function normalizedReportColumns(report: NonNullable<ImportJob['report']>, fields: readonly ImportField[]): Column[] {
  return report.columns.flatMap((header,index) => {
    const field = fields.find(field => field === header);
    return field ? [{index,header,field}] : [];
  });
}

export function NormalizedMapping({columns, assignments, edited, fields, sourceValues, busy, change, revalidate}: {
  columns: Column[]; assignments: ImportMapping['columns']; edited: boolean; fields: readonly ImportField[];
  sourceValues: ImportJob['sourceValues']; busy: boolean; change: (value?: ImportMapping['columns']) => void;
  revalidate: (mapping: ImportMapping) => void;
}) {
  const {t} = useText();
  const checked = importMappingSchema.safeParse({version:1,delimiter:',',columns:assignments});
  return <details className="import-normalized-mapping">
    <summary>{t('import.normalizedMapping')}</summary>
    <MappingEditor columns={columns} assignments={assignments} fields={fields} sourceValues={sourceValues}
      valuesLabel="import.valuesFromSource"
      headerText={header => {
        const field = fields.find(field => field === header);
        return field ? t(`import.field.${field}`) : header;
      }} change={change} disabled={busy} />
    {!checked.success && <p className="muted">{t('import.invalidMapping')}</p>}
    {edited && <div className="button-row">
      <button type="button" className="btn primary" disabled={busy || !checked.success} onClick={() => {
        if (checked.success) revalidate(checked.data);
      }}>{t('import.revalidateMapping')}</button>
      <button type="button" className="btn" disabled={busy} onClick={() => change(undefined)}>
        {t('import.discardMappingChanges')}
      </button>
    </div>}
  </details>;
}
