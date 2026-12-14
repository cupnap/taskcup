import {useState} from 'react';
import {incidentExternalLinkInputSchema, maxIssueKeyLength, peerSiteLinkSchema, type Issue, type PeerSite} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {Field, Input, Notice} from '../../ui/components';
import {usePages} from '../../ui/hooks';
import {issueFormText, issuePath} from '../issues/api';
import {More} from '../issues/common';

export function usePeerLinkFields(issue: Issue | undefined) {
  const {t} = useText();
  const [kind,setKind]=useState('url');
  const sites=usePages<PeerSite>(issue?.actions.includes('peer-sync.view')
    ? '/projects/'+encodeURIComponent(issue.projectId)+'/peer-sites/available' : null);
  async function submit(form: FormData) {
    if (!issue || kind === 'url') return false;
    if (kind === 'site') {
      await send(issuePath(issue.key)+'/peer-site-links','POST',peerSiteLinkSchema,{
        siteId:issueFormText(form,'siteId'),remoteKey:issueFormText(form,'remoteKey'),
      });
    } else if (kind === 'integration') {
      await send(issuePath(issue.key)+'/incidents/external-links','POST',incidentExternalLinkInputSchema,{
        url:issueFormText(form,'integrationUrl').trim(),
      });
    }
    return true;
  }
  const fields = issue && <>
    <Field label={t('links.source')}>
      <select value={kind} onChange={event=>setKind(event.target.value)}>
        <option value="url">{t('peer-sync.remoteAddress')}</option>
        {sites.items.length>0&&<option value="site">{t('peer-sync.remoteSite')}</option>}
        <option value="integration">{t('peer-sync.remoteIntegration')}</option>
      </select>
    </Field>
    {kind==='site'&&<>
      <Field label={t('peer-sync.site')}>
        <select name="siteId" defaultValue="" required>
          <option value="" disabled>{t('peer-sync.choose')}</option>
          {sites.items.map(site=><option key={site.id} value={site.id}>{site.name}</option>)}
        </select>
      </Field>
      {sites.hasMore&&<More busy={sites.busy} more={sites.more}/>}
      <Notice error={sites.error}/>
      <Input dir="ltr" name="remoteKey" label={t('peer-sync.remoteKey')} hint="peer-sync.remoteKeyHelp" maxLength={maxIssueKeyLength} required/>
    </>}
    {kind==='integration'&&<Input name="integrationUrl" type="url" label={t('links.url')}
      hint="peer-sync.remoteIntegrationHelp" maxLength={2048} required/>}
  </>;
  return {fields, showAddress: kind === 'url', submit};
}
