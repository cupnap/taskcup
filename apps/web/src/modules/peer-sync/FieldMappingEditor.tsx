import {peerSyncFieldFormats,peerSyncLocalFields,type PeerSyncFieldMapping} from '@taskcup/shared';
import {useState} from 'react';
import {useText} from '../../i18n';
import {Field,Input} from '../../ui/components';
import {issueFormText} from '../issues/api';

type Draft={id:number;mapping?:PeerSyncFieldMapping};

export function readFieldMappings(form:FormData) {
  const keys=[...form.keys()].flatMap(key=>{
    const match=/^field-map-\d+(?=-local$)/u.exec(key);
    return match?[match[0]]:[];
  });
  return keys.map(key=>{
    const text=issueFormText(form,key+'-values');
    return {
      localField:issueFormText(form,key+'-local'),remoteField:issueFormText(form,key+'-remote'),
      format:issueFormText(form,key+'-format'),
      values:text.split('\n').map(line=>line.trim()).filter(Boolean).map(line=>{
        const [localId,remoteId]=line.split('=').map(part=>part.trim());
        return {localId,remoteId};
      }),
    };
  });
}

export function FieldMappingEditor({mappings}:{mappings:readonly PeerSyncFieldMapping[]}) {
  const {t}=useText();
  const [next,setNext]=useState(mappings.length);
  const [rows,setRows]=useState<Draft[]>(()=>mappings.map((mapping,id)=>({id,mapping})));
  return <details className="peer-sync-details">
    <summary>{t('peer-sync.fieldMappings')}</summary>
    {!rows.length&&<p className="muted">{t('peer-sync.emptyFieldMappings')}</p>}
    {rows.map(({id,mapping})=>{
      const key='field-map-'+id;
      return <fieldset className="peer-sync-fieldset" key={id}>
        <legend>{t('peer-sync.fieldMapping')}</legend>
        <div className="peer-sync-mappings">
          <Input name={key+'-local'} label={t('peer-sync.localField')} list="peer-sync-local-fields" maxLength={80}
            defaultValue={mapping?.localField} required/>
          <Input name={key+'-remote'} label={t('peer-sync.remoteField')} maxLength={80} defaultValue={mapping?.remoteField} required/>
        </div>
        <Field label={t('peer-sync.fieldFormat')}>
          <select name={key+'-format'} defaultValue={mapping?.format??'raw'}>
            {peerSyncFieldFormats.map(format=><option key={format} value={format}>{t(`peer-sync.fieldFormat.${format}`)}</option>)}
          </select>
        </Field>
        <Field label={t('peer-sync.fieldValues')}>
          <textarea name={key+'-values'} rows={3} maxLength={48_000}
            defaultValue={mapping?.values.map(({localId,remoteId})=>localId+' = '+remoteId).join('\n')}/>
        </Field>
        <button type="button" className="text-btn" onClick={()=>setRows(items=>items.filter(item=>item.id!==id))}>
          {t('peer-sync.removeMapping')}
        </button>
      </fieldset>;
    })}
    <datalist id="peer-sync-local-fields">
      {peerSyncLocalFields.map(field=><option key={field} value={field}>{t(`peer-sync.localField.${field}`)}</option>)}
    </datalist>
    <button type="button" className="btn" disabled={rows.length>=50} onClick={()=>{
      setRows(items=>[...items,{id:next}]);
      setNext(value=>value+1);
    }}>{t('peer-sync.addMapping')}</button>
  </details>;
}
