import {useState} from 'react';
import {useText} from '../../i18n';
import {Notice} from '../../ui/components';
import type {useTask} from '../../ui/hooks';
import {TokenVerification} from '../mfa/TokenVerification';

export function CredentialNotice({task}:{task:ReturnType<typeof useTask>}) {
  const {t}=useText();
  const [verifying,setVerifying]=useState(false);
  return <><Notice {...task}/>
    {task.error==='TOKEN_VERIFICATION_REQUIRED'&&<div><button type="button" className="btn" onClick={()=>setVerifying(true)}>{t('mfa.tokenVerify')}</button></div>}
    {verifying&&<TokenVerification close={()=>setVerifying(false)} confirmed={()=>{setVerifying(false);task.clear();}}/>}
  </>;
}
