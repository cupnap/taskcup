import { useState } from 'react';
import { actions, auditAreaSchema, auditOutcomeSchema, type AuditEntry, type User, type Project } from '@taskcup/shared';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Badge, EmptyState, Field, Input, Loading, Notice, Title } from '../../ui/components';
import { DateInput } from '../../ui/DateInput';
import { usePages } from '../../ui/hooks';
import { useActionLabel } from '../permissions/controls';
import { auditOperation } from './audit-context';
import { auditDayBoundary } from './audit-date';
import { AuditExport, AuditSettingsLink } from './AuditControls';

const auditActions = [...actions,'auth.sign-in','auth.sign-out','audit.export'].sort();

export function Audit() {
  const {t,date,lookup,number} = useText();
  const {user} = useSession();
  const allowed = user?.actions?.includes('audit.view');
  const [query,setQuery] = useState('');
  const [dateError,setDateError] = useState<'from'|'to'|'range'>();
  const [datesRevision,reviseDates] = useState(0);
  const records = usePages<AuditEntry>(allowed ? '/admin/audit?'+query : null);
  const people = usePages<User>(allowed?'/users':null);
  const projects = usePages<Project>(allowed?'/projects':null);
  const actorName = (id:string|null) => id ? people.items.find(p=>p.id===id)?.name ?? id : t('integrations.system');
  const projectName = (id:string) => projects.items.find(p=>p.id===id)?.key ?? id;
  const actionName = useActionLabel();
  function source(entry:AuditEntry){
    if (entry.via==='mcp'){
      if (entry.oauthClientName) return t('integrations.viaMcpClient',{name:entry.oauthClientName});
      if (entry.oauthClientId) return t('integrations.mcp');
      if (entry.credentialId) return t('integrations.viaMcpToken',{id:entry.credentialId});
    }
    if (entry.oauthClientId) return t('integrations.viaOAuth');
    if (entry.pluginKey) return t('integrations.viaPlugin',{key:entry.pluginKey});
    return t(`integrations.${entry.via}`);
  }
  const eventName = (entry: AuditEntry) => {
    const subject = entry.objectName ?? entry.objectId ?? t('integrations.unknownObject');
    if (entry.event) {
      const message = lookup(`integrations.audit.${entry.event}`);
      if (message) return message.replace('{name}',()=>subject);
    }
    const {method,route} = entry.details;
    if (entry.via==='mcp'&&route.startsWith('/mcp/')) return lookup('mcp.tool.'+route.slice(5))??actionName(entry.action);
    if (entry.action === 'tokens.accounts' && route === '/service-accounts' && method === 'POST')
      return t('integrations.audit.serviceAccountCreated',{name:subject});
    if (entry.action === 'tokens.accounts' && route === '/service-accounts/:accountId' && method === 'PATCH')
      return t('integrations.audit.serviceAccountUpdated',{name:subject});
    if (method === 'POST' && (route === '/profile/tokens' || route === '/service-accounts/:accountId/tokens'))
      return t('integrations.audit.tokenCreated',{name:subject});
    if (method === 'DELETE' && (route === '/profile/tokens/:tokenId' || route === '/admin/tokens/:tokenId'))
      return t('integrations.audit.tokenRevoked',{name:subject});
    if (route === 'directory-sync/project-without-administrator' && entry.projectId)
      return t('integrations.audit.directoryProjectWithoutAdministrator',{project:projectName(entry.projectId)});
    return actionName(entry.action);
  };
  const context = (entry: AuditEntry) => {
    if (eventName(entry) !== actionName(entry.action)) return undefined;
    const operation = auditOperation(entry);
    const target = entry.objectName ?? (entry.projectId ? projectName(entry.projectId) : undefined);
    return [operation && t(operation), target].filter(Boolean).join(' · ') || undefined;
  };
  return <>
    <Title title={t('integrations.audit')}><AuditSettingsLink/></Title>
    {!allowed ? <Notice error="FORBIDDEN"/> : <>
      <form className="panel int-filters audit-filters" onReset={()=>{
        setQuery('');
        setDateError(undefined);
        reviseDates(value=>value+1);
      }} onSubmit={e=>{
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        const params = new URLSearchParams();
        for (const key of ['action','actorId','projectId','area','outcome','ip']) {
          const value = data.get(key);
          if (typeof value === 'string' && value.trim()) params.set(key,value.trim());
        }
        for (const key of ['from','to'] as const) {
          const value = data.get(key);
          if (typeof value !== 'string' || !value.trim()) continue;
          const bound = auditDayBoundary(value,key==='to',user?.timeZone ?? 'UTC');
          if (!bound) {
            setDateError(key);
            return;
          }
          params.set(key,bound);
        }
        const from = params.get('from');
        const to = params.get('to');
        const invalid = !!from && !!to && from > to;
        setDateError(invalid ? 'range' : undefined);
        if (!invalid) setQuery(params.toString());
      }}>
        {(['from','to'] as const).map(key=><DateInput key={key+datesRevision} name={key} label={t(`integrations.${key}`)}/>)}
        <Field label={t('integrations.auditArea')}><select name="area" defaultValue=""><option value="">{t('integrations.any')}</option>
          {auditAreaSchema.options.map(area=><option key={area} value={area}>{t(`integrations.area.${area}`)}</option>)}</select></Field>
        <Field label={t('integrations.result')}><select name="outcome" defaultValue=""><option value="">{t('integrations.any')}</option>
          {auditOutcomeSchema.options.map(outcome=><option key={outcome} value={outcome}>{t(`integrations.${outcome}`)}</option>)}</select></Field>
        <Field label={t('integrations.action')}><select name="action" defaultValue=""><option value="">{t('integrations.any')}</option>
          {auditActions.map(action=><option key={action} value={action}>{actionName(action)}</option>)}</select></Field>
        <Input name="actorId" label={t('integrations.actor')} list="audit-actors" placeholder={t('integrations.any')}/>
        <datalist id="audit-actors">{people.items.map(person=><option key={person.id} value={person.id} label={person.name}/>)}</datalist>
        <Input name="projectId" label={t('integrations.project')} list="audit-projects" placeholder={t('integrations.any')}/>
        <datalist id="audit-projects">{projects.items.map(project=><option key={project.id} value={project.id} label={project.name}/>)}</datalist>
        <Input name="ip" dir="ltr" label={t('integrations.ip')} placeholder={t('integrations.any')} maxLength={45} autoComplete="off" spellCheck={false}/>
        <div className="button-row"><button className="btn primary">{t('integrations.apply')}</button>
          <button className="text-btn" type="reset">{t('integrations.reset')}</button></div>
        {dateError && <p id="audit-date-error" className="notice error" role="alert">
          {t(dateError==='range'?'integrations.invalidRange':'integrations.invalidAuditZoneDate')}
        </p>}
      </form>
      <AuditExport query={query}/>
      <Notice error={records.error}/>
      {!records.loaded && !records.error && <Loading/>}
      {records.loaded && !records.items.length && <EmptyState icon="audit" title={t('integrations.noAudit')} hint={t('integrations.noAuditHelp')}/>}
      {records.items.length>0 && <div className="table-panel int-table"><table><thead><tr>
        <th>{t('integrations.action')}</th><th>{t('integrations.auditArea')}</th><th>{t('integrations.actor')}</th><th>{t('integrations.at')}</th>
        <th>{t('integrations.result')}</th>
      </tr></thead><tbody>{records.items.map(entry=><tr key={entry.id}>
        <td><strong>{eventName(entry)}</strong>{context(entry) && <small className="int-event-context">{context(entry)}</small>}<details className="int-event"><summary>{t('integrations.details')}</summary>
          <dl className="int-metadata">
            <dt>{t('integrations.action')}</dt><dd>{entry.action}</dd>
            <dt>{t('integrations.auditLevel')}</dt><dd>{t(`integrations.coverage.${entry.level}`)}</dd>
            <dt>{t('integrations.route')}</dt><dd>{entry.details.method} {entry.details.route}</dd>
            {entry.details.rows!==undefined && <><dt>{t('integrations.exportRows')}</dt><dd>{number(entry.details.rows)}</dd></>}
            {entry.details.filter && <><dt>{t('integrations.exportFilter')}</dt><dd><code dir="ltr">{entry.details.filter}</code></dd></>}
            {entry.details.cancelledJobs !== undefined && <><dt>{t('integrations.cancelledJobs')}</dt><dd>{number(entry.details.cancelledJobs)}</dd></>}
            {!!entry.details.issueKeys?.length && <><dt>{t('integrations.affectedIssues')}</dt><dd>{entry.details.issueKeys.join(', ')}</dd></>}
            {entry.objectId && <><dt>{t('integrations.object')}</dt><dd>{entry.objectId}</dd></>}
            {entry.projectId && <><dt>{t('integrations.project')}</dt><dd>{projectName(entry.projectId)}</dd></>}
            {entry.oauthClientId && <><dt>{t('integrations.oauthClient')}</dt><dd>{entry.oauthClientId}</dd></>}
            {entry.credentialId && <><dt>{t('integrations.credential')}</dt><dd>{entry.credentialId}</dd></>}
            {entry.ip && <><dt>{t('integrations.ip')}</dt><dd>{entry.ip}</dd></>}
            <dt>{t('integrations.client')}</dt><dd>{entry.userAgent==='other'?t('integrations.otherClient'):entry.userAgent}</dd>
          </dl></details></td>
        <td data-label={t('integrations.auditArea')}>{t(`integrations.area.${entry.area}`)}</td>
        <td data-label={t('integrations.actor')}><span>{!entry.actorId && (entry.event==='signInFailed' || entry.event==='signInChallenged' || entry.event==='signInThrottled')
          ? t('integrations.unknownActor') : actorName(entry.actorId)}{entry.actorId && <small>{source(entry)}</small>}</span></td>
        <td data-label={t('integrations.at')}><time dateTime={entry.at}>{date(entry.at)}</time></td>
        <td data-label={t('integrations.result')}><Badge variant={entry.outcome==='success' ? 'live' : 'audit-failure'}
          text={t(`integrations.${entry.outcome}`)}/></td>
      </tr>)}</tbody></table></div>}
      {records.hasMore && <button className="btn more" disabled={records.busy} onClick={records.more}>{t('workspace.more')}</button>}
    </>}
  </>;
}
