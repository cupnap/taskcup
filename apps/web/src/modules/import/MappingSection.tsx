import {useRef, type ElementType, type RefObject} from 'react';
import {importSavedMappingInputSchema, type ImportField, type ImportJob, type ImportMapping, type ImportSavedMapping} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Input} from '../../ui/components';
import {Icon} from '../../ui/icon';
import {MappingEditor} from './MappingEditor';

function downloadMapping(mapping: ImportMapping) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(mapping,null,2)],{type:'application/json'}));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = 'taskcup-import-mapping.json';
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url),1000);
}

export function MappingSection({id, Heading, headingRef, system, columns, assignments, fields, sourceValues, mapping, name, selected,
  canSave, canValidate, busy, change, rename, copy, validate, save}: {
  id: string; Heading: ElementType; headingRef: RefObject<HTMLHeadingElement | null>; system: boolean;
  columns: {index: number; header: string}[]; assignments: ImportMapping['columns']; fields: readonly ImportField[];
  sourceValues: ImportJob['sourceValues']; mapping?: ImportMapping; name: string; selected?: ImportSavedMapping;
  canSave: boolean; canValidate: boolean; busy: boolean; change: (value: ImportMapping['columns']) => void;
  rename: (name: string) => void; copy: () => void; validate: () => void; save: (mapping: ImportMapping) => void;
}) {
  const {t} = useText();
  const nameForm = useRef<HTMLFormElement>(null);
  return <section className="panel import-card" aria-labelledby={id}>
    <Heading id={id} ref={headingRef} tabIndex={-1}>{t('import.mapping')}</Heading>
    <p className="muted">{t('import.mappingHint')} {system && t('import.systemMappingHint')}</p>
    <MappingEditor columns={columns} assignments={assignments} fields={fields} sourceValues={sourceValues}
      change={change} disabled={busy} />
    {assignments.length > 0 && !mapping && <p className="muted">{t('import.invalidMapping')}</p>}
    <div className="button-row">
      <button type="button" className="btn primary" disabled={!canValidate} onClick={validate}>{t('import.validate')}</button>
      <button type="button" className="btn" disabled={!mapping || busy} onClick={() => {
        if (mapping) downloadMapping(mapping);
      }}><Icon name="download" />{t('import.downloadMapping')}</button>
    </div>
    {canSave && <form className="import-save-form" ref={nameForm} onSubmit={event => {
      event.preventDefault();
      if (mapping && !busy) save(mapping);
    }}>
      <Input label={t('import.mappingName')} value={name} required maxLength={120} disabled={busy}
        onChange={event => rename(event.currentTarget.value)} />
      <div className="button-row">
        <button className="btn" type="submit" disabled={!mapping || !importSavedMappingInputSchema.shape.name.safeParse(name).success || busy}>
          {t('import.saveMapping')}
        </button>
        {selected && <button className="text-btn" type="button" disabled={busy} onClick={() => {
          copy();
          nameForm.current?.querySelector('input')?.focus();
        }}>{t('import.saveCopy')}</button>}
      </div>
    </form>}
  </section>;
}
