import {useEffect,useRef} from 'react';
import {useText} from '../../i18n';
import {Notice} from '../../ui/components';

export function ConnectionConflict({error,reload}:{error?:string;reload:()=>void}) {
  const {t}=useText();
  const button=useRef<HTMLButtonElement>(null);
  useEffect(()=>{
    if (error==='CONFLICT') button.current?.focus();
  },[error]);
  if (error!=='CONFLICT') return <Notice error={error}/>;
  return <div>
    <p role="alert" className="notice error">{t('crm.stale')}</p>
    <button type="button" className="btn" onClick={reload} ref={button}>{t('crm.reload')}</button>
  </div>;
}
