import { useEffect, useMemo, useState } from 'react';
import { useLocation } from 'react-router-dom';
import type { TokenScope } from '@taskcup/shared';
import { useText } from '../../i18n';
import { Field, Input, Loading, Notice, Title } from '../../ui/components';
import { useResource } from '../../ui/hooks';
import { HeaderContextSlot, WorkspaceBreadcrumbs } from '../workspace/header-context';

type Operation = {
  operationId:string; tags:string[]; 'x-permission':string; 'x-token-scopes':TokenScope[];
  servers?:{url:string}[];
  parameters:{name:string; in:string; schema:unknown}[];
  requestBody?: {content:Record<string,unknown>};
  responses:Record<string,unknown>;
  'x-example-request'?: {query:Record<string,string>; scope:TokenScope};
};
type OutgoingWebhook = {post:{requestBody:{content:Record<string,unknown>}; 'x-signature-examples':{node:string;python:string}}};
type Specification = {
  openapi:string; servers:{url:string}[]; paths:Record<string,Record<string,Operation>>;
  webhooks?:{TaskcupEventV1?:OutgoingWebhook};
};

function Endpoint({path,method,op}: {path:string; method:string; op:Operation}) {
  const {t} = useText();
  const [expanded,setExpanded] = useState(false);
  return <details className="int-endpoint" onToggle={event=>setExpanded(event.currentTarget.open)}>
    <summary><code dir="ltr" className="int-method">{method}</code><code dir="ltr">{path}</code></summary>
    {expanded && <div className="int-operation">
      <dl className="int-metadata"><dt>{t('integrations.permission')}</dt>
        <dd>{op['x-permission']==='public'?t('integrations.public'):op['x-permission']}</dd>
        {op['x-permission']!=='public' && <><dt>{t('integrations.scopes')}</dt>
          <dd>{op['x-token-scopes'].length ? op['x-token-scopes'].join(', ') : t('integrations.sessionOnly')}</dd></>}
      </dl>
      {op.parameters.length>0 && <details><summary>{t('integrations.params')}</summary><pre dir="ltr">{JSON.stringify(op.parameters,null,2)}</pre></details>}
      {op.requestBody && <details><summary>{t('integrations.requestBody')}</summary><pre dir="ltr">{JSON.stringify(op.requestBody.content,null,2)}</pre></details>}
      <details><summary>{t('integrations.responses')}</summary><pre dir="ltr">{JSON.stringify(op.responses,null,2)}</pre></details>
    </div>}
  </details>;
}

function WebhookSignatures({definition}: {definition:OutgoingWebhook}) {
  const {t} = useText();
  const {hash} = useLocation();
  useEffect(() => {
    if (hash === '#webhook-signatures') document.getElementById('webhook-signatures')?.scrollIntoView();
  }, [hash]);
  const examples = definition.post['x-signature-examples'];
  return <section className="panel int-example" id="webhook-signatures">
    <h2>{t('integrations.webhookSignatures')}</h2>
    <p>{t('integrations.webhookSignatureHelp')}</p>
    <p>{t('integrations.webhookDedupHelp')}</p>
    <details><summary>{t('integrations.webhookNode')}</summary><pre dir="ltr"><code>{examples.node}</code></pre></details>
    <details><summary>{t('integrations.webhookPython')}</summary><pre dir="ltr"><code>{examples.python}</code></pre></details>
    <details><summary>{t('integrations.webhookSchema')}</summary><pre dir="ltr"><code>{JSON.stringify(definition.post.requestBody.content,null,2)}</code></pre></details>
  </section>;
}

export function Reference() {
  const {t} = useText();
  const {data,error} = useResource<Specification>('/openapi.json');
  const [search,setSearch] = useState('');
  const [group,setGroup] = useState('');
  const rows = useMemo(()=>Object.entries(data?.paths ?? {}).flatMap(([path,methods])=>
    Object.entries(methods).map(([method,op])=>({path,method:method.toUpperCase(),op})))
    .sort((a,b)=>a.path.localeCompare(b.path)||a.method.localeCompare(b.method)),[data]);
  const groups = [...new Set(rows.flatMap(row=>row.op.tags))].sort();
  const needle = search.trim().toLowerCase();
  const visible = rows.filter(({path,op,method})=>(!group||op.tags.includes(group)) &&
    (method+' '+path+' '+op['x-permission']).toLowerCase().includes(needle));
  const exampleRow = rows.find(({op})=>op['x-example-request']);
  const base = exampleRow?.op.servers?.[0]?.url ?? data?.servers[0]?.url ?? '/api';
  const example = exampleRow?.op['x-example-request'];
  const exampleUrl = exampleRow && example ? new URL(base.replace(/\/$/,'')+exampleRow.path,window.location.origin) : null;
  if (exampleUrl && example) exampleUrl.search = new URLSearchParams(example.query).toString();
  const exampleCommand = exampleUrl ? 'curl -H "Authorization: Bearer $TASKCUP_TOKEN" \\\n  "'+exampleUrl.href+'"' : '';
  return <>
    <HeaderContextSlot><WorkspaceBreadcrumbs section="integrations.docs"/></HeaderContextSlot>
    <Title title={t('integrations.docs')}><div className="button-row">
      <a className="btn" href="/api/openapi.json">{t('integrations.raw')}</a>
      <a className="btn" href="/api/postman.json" download="taskcup.postman_collection.json">{t('integrations.postman')}</a>
    </div></Title>
    <Notice error={error}/>{!data && !error && <Loading/>}
    {data && <>
      {exampleUrl && <section className="panel int-example">
        <h2>{t('integrations.example')}</h2>
        <pre dir="ltr"><code>{exampleCommand}</code></pre>
      </section>}
      {data.webhooks?.TaskcupEventV1 && <WebhookSignatures definition={data.webhooks.TaskcupEventV1} />}
      <div className="int-doc-search">
        <Input dir="ltr" type="search" value={search} label={t('integrations.findRoute')} onChange={e=>setSearch(e.target.value)}/>
        <Field label={t('integrations.group')}><select value={group} onChange={e=>setGroup(e.target.value)}>
          <option value="">{t('integrations.any')}</option>{groups.map(name=><option key={name}>{name}</option>)}
        </select></Field>
      </div>
      {!visible.length && <div className="int-empty">{t('integrations.noRoutes')}</div>}
      {visible.length>0 && <div className="int-endpoints">{visible.map(row=><Endpoint key={row.method+' '+row.path} {...row}/>)}</div>}
    </>}
  </>;
}
