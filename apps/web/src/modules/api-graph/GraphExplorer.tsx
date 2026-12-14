import {useState,type FormEvent} from 'react';
import {graphRequestSchema,type GraphResult} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {Field,Input,Loading,Notice,Title} from '../../ui/components';
import {codeOf,useResource} from '../../ui/hooks';
import {HeaderContextSlot,WorkspaceBreadcrumbs} from '../workspace/header-context';

const examples={
  gateway:`query Projects {
  projects(first: 5) {
    nodes {
      key
      name
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}`,
  graph:`query Relationships {
  workGraph {
    __typename
  }
}`,
};
const paths={gateway:'/graphql',graph:'/work-graph/graphql'};
type Endpoint=keyof typeof paths;

export function GraphExplorer() {
  const {t}=useText();
  const [endpoint,setEndpoint]=useState<Endpoint>('gateway');
  const [queries,setQueries]=useState(examples);
  const [variables,setVariables]=useState('{}');
  const [operationName,setOperationName]=useState('');
  const [running,setRunning]=useState(false);
  const [invalidVariables,setInvalidVariables]=useState(false);
  const [error,setError]=useState<string>();
  const [result,setResult]=useState<GraphResult>();
  const [showSchema,setShowSchema]=useState(false);
  const documentation=useResource<{schema:string}>(showSchema ? '/graphql/schema' : null);

  async function run(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (running) return;
    setError(undefined);
    setInvalidVariables(false);
    setResult(undefined);
    let values:unknown;
    try {
      values=JSON.parse(variables.trim() || '{}');
    } catch {
      setInvalidVariables(true);
      return;
    }
    if (values===null || typeof values!=='object' || Array.isArray(values)) {
      setInvalidVariables(true);
      return;
    }
    setRunning(true);
    try {
      setResult(await send<GraphResult>(paths[endpoint],'POST',graphRequestSchema,{
        query:queries[endpoint],variables:values,operationName:operationName.trim() || undefined,
      }));
    } catch (failure) {
      setError(codeOf(failure));
    } finally {
      setRunning(false);
    }
  }

  return <>
    <HeaderContextSlot><WorkspaceBreadcrumbs section="api-graph.title"/></HeaderContextSlot>
    <Title title={t('api-graph.title')}/>
    <div className="graph-explorer">
      <form className="panel graph-request" onSubmit={event=>void run(event)}>
        <Field label={t('api-graph.endpoint')}>
          <select value={endpoint} disabled={running} onChange={event=>{
            setEndpoint(event.target.value as Endpoint);
            setResult(undefined);
            setError(undefined);
          }}>
            <option value="gateway">{t('api-graph.gateway')}</option>
            <option value="graph">{t('api-graph.graph')}</option>
          </select>
        </Field>
        <Field label={t('api-graph.query')} hint="api-graph.queryHint">
          <textarea className="graph-editor" dir="ltr" spellCheck={false} autoCapitalize="off" maxLength={16000}
            value={queries[endpoint]} onChange={event=>setQueries({...queries,[endpoint]:event.target.value})}
            onKeyDown={event=>{
              if (event.key==='Enter' && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}/>
        </Field>
        <details className="graph-parameters">
          <summary>{t('api-graph.advanced')}</summary>
          <Input dir="ltr" label={t('api-graph.operation')} value={operationName} maxLength={128} onChange={event=>setOperationName(event.target.value)}/>
          <Field label={t('api-graph.variables')}>
            <textarea className="graph-variables" dir="ltr" value={variables} spellCheck={false} aria-invalid={invalidVariables}
              onChange={event=>{setVariables(event.target.value);setInvalidVariables(false);}}/>
          </Field>
        </details>
        {invalidVariables && <p className="notice error" role="alert">{t('api-graph.error.variables')}</p>}
        <button className="btn primary" disabled={running || !queries[endpoint].trim()}>{t('api-graph.run')}</button>
      </form>
      <section className="panel graph-response" aria-label={t('api-graph.result')} aria-busy={running}>
        <h2>{t('api-graph.result')}</h2>
        {error && <Notice error={error}/>}
        {running && <p className="graph-placeholder" role="status">{t('api-graph.running')}</p>}
        {result && <>
          <span className="graph-announcement" role="status">{t('api-graph.received')}</span>
          <pre dir="ltr" tabIndex={0}><code>{JSON.stringify(result,null,2)}</code></pre>
        </>}
        {!error && !running && !result && <p className="graph-placeholder">{t('api-graph.empty')}</p>}
      </section>
    </div>
    <details className="panel graph-schema" onToggle={event=>setShowSchema(event.currentTarget.open)}>
      <summary>{t('api-graph.schema')}</summary>
      <Notice error={documentation.error}/>
      {showSchema && !documentation.data && !documentation.error && <Loading/>}
      {documentation.data && <pre dir="ltr" tabIndex={0}><code>{documentation.data.schema}</code></pre>}
    </details>
  </>;
}
