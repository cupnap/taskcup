import type {AuditCredentialEvent} from '@taskcup/shared';
import type {Transaction} from '../../core';
import {appendAudit,auditContext,auditCredentialName} from '../../core/audit';

type ClientIdentity={id:string;name:string};

export function consentActivity(app:ClientIdentity,allowed:boolean) {
  const audit=auditContext.getStore();
  if (audit) {
    audit.oauthClientId=app.id;
    audit.objectId=app.id;
    audit.subject={event:allowed?'oauthConsent':'oauthDeclined',name:auditCredentialName(app.name)};
  }
}

export function tokenActivity(tx:Transaction,source:{ip:string;userAgent:string},authenticated:ClientIdentity & {service_account_id:string|null}) {
  return async (event:Extract<AuditCredentialEvent,`oauth${string}`>,userId:string,app:ClientIdentity=authenticated)=>{
    await appendAudit(tx.client,null,{
      action:'oauth.resources',actorId:userId,via:authenticated.service_account_id?'service':'token',
      projectId:null,objectId:app.id,oauthClientId:authenticated.id,credentialId:null,
      subject:{event,name:auditCredentialName(app.name)},...source,
      details:{method:'POST',route:event==='oauthRevoked'?'/oauth/revoke':'/oauth/token'},
    });
    if (event==='oauthReuseDetected' || event==='oauthCodeReuseDetected') {
      tx.publish({type:'mfa.security.notice',payload:{userId,kind:event==='oauthReuseDetected'?'oauth-refresh-reuse':'oauth-code-reuse'}});
    }
  };
}
export type RecordTokenActivity=ReturnType<typeof tokenActivity>;
