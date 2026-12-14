import {importDelimiterSchema, importFileEncodingSchema, importFileFormatSchema, importJobInputSchema,
  type ImportJobOptions} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field} from '../../ui/components';

export type SourceOptions = Pick<ImportJobOptions,'format'|'encoding'|'dateFormat'|'createUsers'|'grantProjectRoles'> & {
  delimiter: NonNullable<ImportJobOptions['delimiter']>;
};
export const defaultSourceOptions: SourceOptions = {
  format:'csv', encoding:'auto', dateFormat:'iso', createUsers:false, grantProjectRoles:false, delimiter:',',
};

const delimiterLabels = {',':'comma', ';':'semicolon', '\t':'tab', '|':'pipe'} as const;
const formats = ['csv','json'] as const;

export function ImportSourceOptions({options, onChange, system, canCreateUsers, canGrantProjectRoles, disabled}: {
  options: SourceOptions;
  onChange: (value: SourceOptions) => void;
  system: boolean;
  canCreateUsers: boolean;
  canGrantProjectRoles: boolean;
  disabled: boolean;
}) {
  const {t} = useText();
  return <>
    <div className="import-source-fields">
      <Field label={t('import.format')}>
        <select value={options.format} disabled={disabled} onChange={event => {
          const format = importFileFormatSchema.parse(event.currentTarget.value);
          onChange({...options,format});
        }}>
          {formats.map(format => <option key={format} value={format}>{t(`import.format.${format}`)}</option>)}
          {!system && <optgroup label={t('import.providerFiles')}>
            {importFileFormatSchema.options.filter(format => format !== 'csv' && format !== 'json').map(format =>
              <option key={format} value={format}>{t(`import.format.${format}`)}</option>)}
          </optgroup>}
        </select>
      </Field>
      {options.format === 'csv' && <Field label={t('import.delimiter')}>
        <select value={options.delimiter} disabled={disabled} onChange={event => {
          onChange({...options,delimiter:importDelimiterSchema.parse(event.currentTarget.value)});
        }}>
          {importDelimiterSchema.options.map(delimiter => <option key={delimiter} value={delimiter}>
            {t(`import.${delimiterLabels[delimiter]}`)}
          </option>)}
        </select>
      </Field>}
      <Field label={t('import.encoding')}>
        <select value={options.encoding} disabled={disabled} onChange={event => {
          onChange({...options,encoding:importFileEncodingSchema.parse(event.currentTarget.value)});
        }}>
          {importFileEncodingSchema.options.map(encoding =>
            <option key={encoding} value={encoding}>{t(`import.encoding.${encoding}`)}</option>)}
        </select>
      </Field>
      {(options.format === 'csv' || options.format === 'json') && <Field label={t('import.dateFormat')}>
        <select value={options.dateFormat} disabled={disabled} onChange={event => {
          onChange({...options,dateFormat:importJobInputSchema.shape.dateFormat.removeDefault().parse(event.currentTarget.value)});
        }}>
          {importJobInputSchema.shape.dateFormat.removeDefault().options.map(format =>
            <option key={format} value={format}>{t(`import.dateFormat.${format}`)}</option>)}
        </select>
      </Field>}
    </div>
    {canCreateUsers && <label className="import-checkbox">
      <input type="checkbox" checked={options.createUsers} disabled={disabled} onChange={event => {
        onChange({...options,createUsers:event.currentTarget.checked});
      }} />
      {t('import.createUsers')}
    </label>}
    {canGrantProjectRoles && options.format === 'json' && <label className="import-checkbox">
      <input type="checkbox" checked={options.grantProjectRoles} disabled={disabled} onChange={event => {
        onChange({...options,grantProjectRoles:event.currentTarget.checked});
      }} />
      {t('import.grantProjectRoles')}
    </label>}
  </>;
}
