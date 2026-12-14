import {useRef,useState} from 'react';
import type {FormTemplate} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field,Notice} from '../../ui/components';
import {copyText} from '../../ui/editor/clipboard';
import {useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {Dialog} from '../issue-config/controls';
import {collectorCode,collectorScript} from './paths';

export function CollectorSnippet({template,close}:{template:FormTemplate;close:()=>void}) {
  const {t}=useText();
  const copy=useTask();
  const [format,setFormat]=useState<'script'|'iframe'>('script');
  const custom=template.collector?.trigger==='custom';
  const code=format==='iframe'?collectorCode(template.id,t('forms.collectorTitle')):collectorScript(template.id,custom);
  const snippet=useRef<HTMLTextAreaElement>(null);
  async function copySnippet() {
    if (window.isSecureContext&&navigator.clipboard) return copyText(code);
    snippet.current?.focus();
    snippet.current?.select();
    if (!document.execCommand('copy')) throw new Error('Clipboard unavailable');
  }
  return <Dialog title={t('forms.embedCode')} close={close} busy={false}>
    <div className="forms-stack">
      <p className="muted">{t('forms.collectorHint')}</p>
      <div className="forms-actions">
        <button type="button" className="btn" aria-pressed={format==='script'} onClick={()=>setFormat('script')}>
          {t('forms.collectorScript')}
        </button>
        <button type="button" className="btn" aria-pressed={format==='iframe'} onClick={()=>setFormat('iframe')}>
          {t('forms.collectorIframe')}
        </button>
      </div>
      <Field label={t('forms.embedCode')}>
        <textarea className="forms-code" ref={snippet} rows={custom&&format==='script'?9:4} readOnly value={code}
          data-initial-focus onFocus={event=>event.currentTarget.select()}/>
      </Field>
      {custom&&format==='script'&&<>
        <p className="muted">{t('forms.collectorCustomHint')}</p>
        <details>
          <summary>{t('forms.collectorFieldIds')}</summary>
          <ul className="forms-origins">{template.fields.filter(field=>!['section','attachment'].includes(field.kind))
            .map(field=><li key={field.id}>{field.label}<br/><code>{field.id}</code></li>)}</ul>
        </details>
      </>}
      <ul className="forms-origins">{template.collector?.origins.map(origin=><li key={origin}><code>{origin}</code></li>)}</ul>
      <Notice {...copy}/>
      <div className="forms-actions forms-footer">
        <button type="button" className="btn primary" disabled={copy.busy}
          onClick={()=>void copy.run(copySnippet,'forms.embedCopied')}><Icon name="copy"/>{t('forms.copyEmbed')}</button>
      </div>
    </div>
  </Dialog>;
}
