import {useRef} from 'react';
import {importRepeatableFields, type ImportField, type ImportJob, type ImportMapping} from '@taskcup/shared';
import {useText, type MessageKey} from '../../i18n';
import {Field} from '../../ui/components';
import {Icon} from '../../ui/icon';

type Assignment = ImportMapping['columns'][number];
type Values = NonNullable<Assignment['values']>;
export type ImportColumn = Pick<Assignment,'index'|'header'>;

const repeatable = new Set<ImportField>(importRepeatableFields);
const fieldHints: Partial<Record<ImportField,MessageKey>> = {
  assignee:'import.hint.person',
  reporter:'import.hint.person',
  parent:'import.hint.parent',
  links:'import.hint.links',
  worklogs:'import.hint.worklogs',
  attachments:'import.hint.attachments',
  customFields:'import.hint.customFields',
};

export function MappingEditor({columns, assignments, fields, sourceValues, valuesLabel = 'import.valuesInFile', headerText, change, disabled}: {
  columns: ImportColumn[];
  assignments: Assignment[];
  fields: readonly ImportField[];
  sourceValues: ImportJob['sourceValues'];
  valuesLabel?: MessageKey;
  headerText?: (header: string) => string;
  change: (assignments: Assignment[]) => void;
  disabled: boolean;
}) {
  const {t,number} = useText();
  const byIndex = new Map(assignments.map(assignment => [assignment.index,assignment]));
  const assigned = new Map(assignments.map(assignment => [assignment.field,assignment.index]));
  const values = new Map(sourceValues.map(entry => [entry.index,entry]));

  function replace(index: number, assignment?: Assignment) {
    const rest = assignments.filter(item => item.index !== index);
    change(assignment ? [...rest,assignment].sort((a,b) => a.index - b.index) : rest);
  }

  return <ul className="import-assignments">
    {columns.map(column => {
      const assignment = byIndex.get(column.index);
      return <li key={column.index}>
        <Field label={t('import.column', {position:number(column.index+1),header:headerText?.(column.header) ?? (column.header || t('import.untitled'))})}
          hint={assignment && fieldHints[assignment.field]}>
          <select value={assignment?.field ?? ''} disabled={disabled} onChange={event => {
            const value = event.currentTarget.value;
            const field = fields.find(candidate => candidate === value);
            replace(column.index,field ? {...column,field} : undefined);
          }}>
            <option value="">{t('import.skip')}</option>
            {fields.map(field => <option key={field} value={field}
              disabled={!repeatable.has(field) && assigned.has(field) && assigned.get(field) !== column.index}>
              {t(`import.field.${field}`)}
            </option>)}
          </select>
        </Field>
        {assignment && <ValueMapping key={assignment.field} values={assignment.values ?? []} disabled={disabled} sample={values.get(column.index)}
          valuesLabel={valuesLabel} change={values => replace(column.index,{...assignment, values:values.length ? values : undefined})} />}
      </li>;
    })}
  </ul>;
}

function ValueMapping({values, change, disabled, sample, valuesLabel}: {
  values: Values; change: (values: Values) => void; disabled: boolean; sample?: ImportJob['sourceValues'][number]; valuesLabel: MessageKey;
}) {
  const {t,number} = useText();
  const add = useRef<HTMLButtonElement>(null);
  const replacements = useRef<HTMLDivElement>(null);
  const used = new Set(values.map(item => item.from));
  function edit(index: number, field: keyof Values[number], value: string) {
    change(values.map((item, at) => at === index ? {...item,[field]:value} : item));
  }
  function append(from: string, field: 'source'|'replacement') {
    change([...values,{from,to:''}]);
    requestAnimationFrame(() => {
      const row = replacements.current?.lastElementChild;
      const fields = row?.querySelectorAll('textarea');
      fields?.[field === 'source' ? 0 : 1]?.focus();
    });
  }
  return <details className="import-value-mapping">
    <summary>{values.length ? t('import.valueMappingCount',{count:number(values.length)}) : t('import.valueMapping')}</summary>
    <div className="import-value-list">
      {!!sample?.values.length && <Field label={t(valuesLabel)} hint={sample.truncated ? 'import.valuesTruncated' : undefined}>
        <select value="" disabled={disabled || values.length >= 100} onChange={event => {
          const original = sample.values[Number(event.currentTarget.value)];
          if (original !== undefined && !used.has(original)) append(original,'replacement');
        }}>
          <option value="" disabled>{t('import.chooseValue')}</option>
          {sample.values.map((value,index) => <option key={index} value={index} disabled={used.has(value)}>
            {value.length > 120 ? t('import.shortValue',{value:value.slice(0,120)}) : value || t('import.emptyValue')}
          </option>)}
        </select>
      </Field>}
      <div className="import-value-pairs" ref={replacements}>{values.map(({from,to}, index) => <div className="import-value-pair" key={index}>
        <Field label={t('import.valueFrom')}>
          <textarea rows={2} value={from} maxLength={20000} disabled={disabled}
            onChange={event => edit(index,'from',event.currentTarget.value)} />
        </Field>
        <Field label={t('import.valueTo')}>
          <textarea rows={2} value={to} maxLength={20000} disabled={disabled}
            onChange={event => edit(index,'to',event.currentTarget.value)} />
        </Field>
        <button type="button" className="btn" disabled={disabled} onClick={() => {
          change(values.filter((_, at) => at !== index));
          requestAnimationFrame(() => add.current?.focus());
        }}>{t('import.removeValue',{position:number(index+1)})}</button>
      </div>)}</div>
      <button type="button" className="btn" ref={add} disabled={disabled || values.length >= 100}
        onClick={() => append('','source')}><Icon name="plus" />{t('import.addValue')}</button>
    </div>
  </details>;
}
