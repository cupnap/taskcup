import {useState} from 'react';
import {Link} from 'react-router-dom';
import type {Project} from '@taskcup/shared';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Field, Loading, Notice} from '../../ui/components';
import {usePages} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {copyIssueText} from '../issue-ops/api';
import {More} from '../issues/common';
import {HeaderContextSlot, WorkspaceBreadcrumbs} from '../workspace/header-context';

const tools = [
  {name: 'Zapier', instructions: 'links.zapierRead'},
  {name: 'Make', instructions: 'links.makeRead'},
  {name: 'n8n', instructions: 'links.n8nRead'},
  {name: 'Workato', instructions: 'links.workatoRead'},
  {name: 'Power Automate', instructions: 'links.powerRead'},
] as const;

type Tool = typeof tools[number]['name'];

function downloadWorkflow(url: string) {
  const trigger = 'Run manually';
  const action = 'Read Taskcup issues';
  const workflow = {
    name: 'Taskcup – Read issues', active: false, settings: {executionOrder: 'v1'},
    nodes: [
      {id: 'dff91b48-d441-49fa-808e-a1037724dfb1', name: trigger, type: 'n8n-nodes-base.manualTrigger',
        typeVersion: 1, position: [0, 0], parameters: {}},
      {id: '51648e90-14a2-4705-809b-861decb45bf1', name: action, type: 'n8n-nodes-base.httpRequest',
        typeVersion: 4.2, position: [240, 0], parameters: {url, authentication: 'genericCredentialType',
          genericAuthType: 'httpHeaderAuth', options: {redirect: {redirect: {followRedirects: false}}}}},
    ],
    connections: {[trigger]: {main: [[{node: action, type: 'main', index: 0}]]}},
  };
  downloadJson('taskcup-n8n-read-issues.json', workflow);
}

function downloadMakeBlueprint(url: string) {
  // Scenario HTTP action shape from the Make API incomplete-executions reference.
  downloadJson('taskcup-make-read-issues.blueprint.json', {
    name: 'Taskcup – Read issues',
    flow: [{
      id: 1, module: 'http:ActionSendData', version: 3, parameters: {handleErrors: true},
      mapper: {
        url, method: 'get', headers: [{name: 'Authorization', value: 'Bearer <TASKCUP_API_TOKEN>'}],
        qs: [], gzip: true, ca: '', authPass: '', authUser: '', timeout: '', bodyType: '', shareCookies: false,
        parseResponse: true, followRedirect: false, useQuerystring: false, rejectUnauthorized: true,
      },
      metadata: {designer: {x: 0, y: 0}},
    }],
    metadata: {version: 1, scenario: {roundtrips: 1, maxErrors: 3, confidential: true}, designer: {orphans: []}},
  });
}

function downloadJson(name: string, data: unknown) {
  const source = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2) + '\n'], {type: 'application/json'}));
  const link = document.createElement('a');
  link.href = source;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(source), 0);
}

export function IntegrationTemplates() {
  const {t} = useText();
  const {user} = useSession();
  const [tool, setTool] = useState<Tool>('Zapier');
  const [projectId, setProjectId] = useState('');
  const [copy, setCopy] = useState<'copied' | 'failed'>();
  const projects = usePages<Project>('/projects');
  const project = projects.items.find(item => item.id === projectId);
  const guide = tools.find(entry => entry.name === tool)!.instructions;
  const query = new URLSearchParams({q: `project = "${project?.key ?? 'PROJ'}"`, columns: 'key,title', limit: '50'});
  const url = new URL('/api/query/search?' + query, window.location.origin).href;
  const request = `curl -X GET '${url}' \\\n  -H 'Authorization: Bearer <TASKCUP_API_TOKEN>'`;
  return <section className="links-page links-templates">
    <HeaderContextSlot><WorkspaceBreadcrumbs section="links.templates" /></HeaderContextSlot>
    <header className="links-heading">
      <div><h1>{t('links.templates')}</h1><p className="muted">{t('links.templatesHelp')}</p></div>
      <Link className="btn" to="/api-reference"><Icon name="book" />{t('links.apiReference')}</Link>
    </header>
    <section className="panel links-template-panel">
      <div className="links-form-grid">
        <Field label={t('links.tool')}>
          <select value={tool} onChange={event => {setTool(event.target.value as Tool); setCopy(undefined);}}>
            {tools.map(entry => <option key={entry.name}>{entry.name}</option>)}
          </select>
        </Field>
        <Field label={t('issues.field.project')}>
          <select value={projectId} onChange={event => {setProjectId(event.target.value); setCopy(undefined);}}>
            <option value="">{t('links.chooseProject')}</option>
            {projects.items.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </Field>
      </div>
      {!projects.loaded && !projects.error && <Loading />}
      <Notice error={projects.error} />
      {projects.hasMore && <More busy={projects.busy} more={projects.more} />}
    </section>
    <section className="panel links-template-panel">
      <h2>{t('links.templateRead')}</h2>
      <ol>
        <li>{t('links.readToken')} <Link to="/profile/tokens">{t('links.tokenLink')}</Link></li>
        <li>{t(guide)}</li>
        <li>{t('links.fieldsHelp')}</li>
      </ol>
      {project && <>
        <pre dir="ltr" className="links-template-code" aria-label={t('links.templateRequest')}><code>{request}</code></pre>
        <div className="links-template-actions">
          {tool === 'n8n' && <button className="btn primary" type="button" onClick={() => downloadWorkflow(url)}>
            <Icon name="download" />{t('links.n8nDownload')}
          </button>}
          {tool === 'Make' && <button className="btn primary" type="button" onClick={() => downloadMakeBlueprint(url)}>
            <Icon name="download" />{t('links.makeDownload')}
          </button>}
          <button className="btn" type="button" onClick={() => void copyIssueText(request).then(() => setCopy('copied'), () => setCopy('failed'))}>
            <Icon name="copy" />{t(copy === 'copied' ? 'identity.copied' : 'links.copyTemplate')}
          </button>
        </div>
        {copy === 'failed' && <p className="notice error" role="alert">{t('links.copyFailed')}</p>}
      </>}
    </section>
    <section className="panel links-template-panel">
      <h2>{t('links.templateEvent')}</h2>
      <p>{t('links.eventDestination')}</p>
      <p>{t('links.eventVerify')}</p>
      {project?.actions.includes('webhook.project.manage') &&
        <Link to={'/projects/' + project.id + '/settings/webhooks'}>{t('links.eventConfig')}</Link>}
      {user?.actions?.includes('webhook.manage') && <Link to="/admin/webhooks">{t('links.eventGlobalConfig')}</Link>}
    </section>
  </section>;
}
