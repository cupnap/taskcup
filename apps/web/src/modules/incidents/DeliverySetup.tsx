import {useRef,useState} from 'react';
import {incidentRelayTemplates,type IncidentConnection} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field} from '../../ui/components';
import {Icon} from '../../ui/icon';
import {Dialog} from '../chat/common';

const relaySettings=[
  ['INCIDENT_RELAY_TARGET','incidents.relayTarget'],
  ['INCIDENT_RELAY_SIGNING_SECRET','incidents.relaySigningSecret'],
  ['INCIDENT_RELAY_PROVIDER_TOKEN','incidents.relayProviderToken'],
] as const;

export function DeliverySetup({item,close}:{item:IncidentConnection;close:()=>void}) {
  const {t}=useText();
  const field=useRef<HTMLTextAreaElement>(null);
  const [copied,setCopied]=useState<boolean>();
  const url=new URL('/api/incidents/hooks/'+item.id,window.location.origin).href;
  const template=item.provider==='datadog'||item.provider==='new-relic'?incidentRelayTemplates[item.provider]:null;
  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      const input=field.current;
      if (!input) return;
      input.focus();
      input.select();
      try {
        setCopied(document.execCommand('copy'));
      } catch {
        setCopied(false);
      }
    }
  }
  return <Dialog title={t('incidents.setupTitle',{provider:t(`incidents.provider.${item.provider}`)})} close={close}
    footer={<div className="button-row incident-dialog-actions">
      <button className="btn" type="button" onClick={close}>{t('workspace.close')}</button>
    </div>}>
    <div className="stack incident-editor">
      <p>{t(`incidents.setup.${item.provider}`)}</p>
      <Field label={t('incidents.hookUrl')}>
        <textarea ref={field} value={url} className="incident-endpoint" rows={2}
          readOnly spellCheck={false} data-initial-focus/>
      </Field>
      <div className="button-row">
        <button className="btn" type="button" onClick={()=>void copy()}><Icon name="copy"/>{t('identity.copy')}</button>
        {copied!==undefined&&<span className="muted" role="status">{t(copied?'identity.copied':'incidents.copyHint')}</span>}
      </div>
      {template&&<>
        <details className="incident-template">
          <summary>{t('incidents.relaySetup')}</summary>
          <p>{t('incidents.relayStart',{command:'pnpm --filter @taskcup/api incident-relay',address:'127.0.0.1:3010'})}</p>
          <dl>
            {relaySettings.map(([variable,message])=><div key={variable}>
              <dt><code>{variable}</code></dt>
              <dd>{t(message)}</dd>
            </div>)}
          </dl>
          <p>{t('incidents.relayAuthorization',{header:'Authorization: Bearer <provider-token>'})}</p>
          <p className="muted">{t('incidents.relayHeaders')}</p>
        </details>
        <details className="incident-template">
          <summary>{t('incidents.payloadTemplate')}</summary>
          <pre dir="ltr">{template}</pre>
        </details>
      </>}
    </div>
  </Dialog>;
}
