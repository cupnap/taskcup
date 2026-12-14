import {useEffect, useState} from 'react';
import {useText} from '../../i18n';
import {Field, Input} from '../../ui/components';
import {usePages} from '../../ui/hooks';

const fields = {
  accounts:['name','email','domain'],
  providers:['name','protocol','enabled'],
  domains:['name','verified','approved'],
} as const;
type Section = keyof typeof fields;
type Sort = typeof fields[Section][number];
export function useSsoDirectory<T>(section:Section,version=0) {
  const [query,setQuery] = useState('');
  const [filter,setFilter] = useState('');
  const [order,setOrder] = useState<Sort>('name');
  const [direction,setDirection] = useState('asc');
  useEffect(()=>{
    const timer = setTimeout(()=>setFilter(query.trim()),200);
    return ()=>clearTimeout(timer);
  },[query]);
  const params = new URLSearchParams({order,direction});
  if (filter) params.set('q',filter);
  const list = usePages<T>('/admin/sso/'+section+'?'+params,version);
  return {...list,filtered:!!filter,controls:{section,query,setQuery,order,setOrder,direction,setDirection}};
}
type Controls = ReturnType<typeof useSsoDirectory>['controls'];

export function DirectoryControls({section,query,setQuery,order,setOrder,direction,setDirection}:Controls) {
  const {t} = useText();
  return <div className="sso-filter">
    <Input label={t(`sso.search.${section}`)} value={query} maxLength={254} type="search" onChange={event=>setQuery(event.target.value)} />
    <Field label={t('sso.sort')}><select value={order} onChange={event=>setOrder(event.target.value as Sort)}>
      {fields[section].map(field=><option key={field} value={field}>{t(`sso.sort.${field}`)}</option>)}
    </select></Field>
    <Field label={t('sso.direction')}><select value={direction} onChange={event=>setDirection(event.target.value)}>
      <option value="asc">{t('sso.ascending')}</option><option value="desc">{t('sso.descending')}</option>
    </select></Field>
  </div>;
}
