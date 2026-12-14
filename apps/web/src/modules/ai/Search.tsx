import {useEffect,useState} from 'react';
import {Link,useSearchParams} from 'react-router-dom';
import {maxIssueKeyLength,type AiSearchItem} from '@taskcup/shared';
import {useText} from '../../i18n';
import {EmptyState,Field,Input,Loading,Notice,Title} from '../../ui/components';
import {usePages} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {More} from '../issues/common';
import {HeaderContextSlot,WorkspaceBreadcrumbs} from '../workspace/header-context';
import {useAiAvailability} from './availability';
import {AiJobStatus,aiJobLanguage,useAiJob} from './jobs';

const sources=['all','issue','git','resource'] as const;
type Source=(typeof sources)[number];
type SearchMode='text'|'meaning';
type SearchItem=AiSearchItem & {similarity?:number};
const path='/search/sources';

function sourceOf(value:string|null):Source {
  return sources.find(source=>source===value)??'all';
}

function sourceLabel(source:string) {
  return source==='issue' || source==='git' || source==='resource' ? `ai.source.${source}` as const : 'ai.source.connected';
}

function ResultLink({result}:{result:AiSearchItem}) {
  if (/^\/browse\/[A-Za-z0-9_%-]+$/.test(result.url)) return <Link to={result.url}>{result.title}</Link>;
  try {
    const url=new URL(result.url);
    if ((url.protocol==='https:' || url.protocol==='http:') && !url.username && !url.password)
      return <a href={url.href} target="_blank" rel="noopener noreferrer">{result.title}</a>;
  } catch {
    // Unknown URL formats still get a readable title.
  }
  return <span>{result.title}</span>;
}

function Results({endpoint,resources=false}:{endpoint:string;resources?:boolean}) {
  const {t}=useText();
  const entries=usePages<AiSearchItem>(endpoint);
  const empty=entries.loaded && !entries.items.length;
  return <div className="ai-results">
    {!entries.loaded && !entries.error && <Loading/>}
    <Notice error={entries.error}/>
    {empty && <EmptyState icon={resources?'link':'search'} title={t(resources?'ai.resourcesEmpty':'ai.searchEmpty')}
      hint={t(resources?'ai.resourcesEmptyHint':'ai.searchEmptyHint')}/>}
    <ResultList items={entries.items}/>
    {entries.hasMore && <More busy={entries.busy} more={entries.more}/>}
  </div>;
}

function ResultList({items}:{items:readonly SearchItem[]}) {
  const {t,locale}=useText();
  if (!items.length) return null;
  const percent=new Intl.NumberFormat(locale,{style:'percent'});
  return <ul className="ai-result-list">
    {items.map(result=><li key={result.source+':'+result.id}>
      <div className="ai-result-item">
        <div className="ai-result-title"><ResultLink result={result}/></div>
        <small className="muted">{t(sourceLabel(result.source))}</small>
      </div>
      {result.detail && <p className="muted">{result.detail}</p>}
      {result.similarity!==undefined && <small className="muted">
        {t('ai.similarity',{score:percent.format(result.similarity)})}
      </small>}
    </li>)}
  </ul>;
}

export function AiRelatedResources({issueKey}:{issueKey:string}) {
  return <Results endpoint={'/ai/resources?'+new URLSearchParams({issueKey})} resources/>;
}

export function AiSearchLink({compact=false}:{compact?:boolean}) {
  const {t}=useText();
  const {features}=useAiAvailability();
  if (!features.includes('search') && !features.includes('semanticSearch')) return null;
  const label=t('ai.feature.search');
  return <Link to={path} className={compact?'icon-btn ai-toolbar':'btn'} aria-label={compact?label:undefined}
    title={compact?label:undefined}><Icon name="globe"/>{!compact && label}</Link>;
}

export function AiSearch() {
  const {t}=useText();
  const {features,ready}=useAiAvailability();
  const [params,setParams]=useSearchParams();
  const text=params.get('text')?.trim()??'';
  const source=sourceOf(params.get('source'));
  const lexical=features.includes('search');
  const semantic=features.includes('semanticSearch');
  return <section>
    <HeaderContextSlot>
      <WorkspaceBreadcrumbs section="ai.feature.search"/>
    </HeaderContextSlot>
    <Title title={t('ai.feature.search')}/>
    {!ready ? <Loading/> : lexical || semantic ? <SearchBody text={text} source={source} lexical={lexical} semantic={semantic} submit={(value,filter)=>{
      const next=new URLSearchParams({text:value});
      if (filter!=='all') next.set('source',filter);
      setParams(next);
    }}/> : <Notice error="AI_DISABLED"/>}
  </section>;
}

function SearchBody({text,source,submit,lexical,semantic}:{
  text:string;source:Source;submit:(text:string,source:Source)=>void;lexical:boolean;semantic:boolean;
}) {
  const {t,locale}=useText();
  const [draft,setDraft]=useState(text);
  const [filter,setFilter]=useState(source);
  const [selectedMode,setSelectedMode]=useState<SearchMode>('text');
  const [appliedMode,setAppliedMode]=useState<SearchMode>();
  const job=useAiJob();
  const mode=lexical && semantic ? selectedMode : semantic ? 'meaning' : 'text';
  useEffect(()=>{setDraft(text);setFilter(source);setAppliedMode(undefined);},[text,source]);
  const query=new URLSearchParams({text});
  if (source!=='all') query.set('source',source);
  const showMeaning=semantic && appliedMode==='meaning';
  const matches=showMeaning && job.output?.feature==='semanticSearch' ? job.output.items : undefined;
  function search() {
    const phrase=draft.trim();
    if (!phrase) return;
    setAppliedMode(mode);
    if (mode==='meaning') job.run({feature:'semanticSearch',text:phrase,language:aiJobLanguage(locale),
      ...(filter!=='all' && {source:filter})});
    else submit(phrase,filter);
  }
  return <div className="ai-page">
    <form className="panel ai-panel ai-search-form" onSubmit={event=>{event.preventDefault();search();}}>
      <Input label={t('ai.searchField')} type="search" required maxLength={maxIssueKeyLength} placeholder={t('ai.searchExample')}
        value={draft} onChange={event=>setDraft(event.currentTarget.value)}/>
      <Field label={t('ai.sourceLabel')}>
        <select value={filter} onChange={event=>setFilter(sourceOf(event.currentTarget.value))}>
          {sources.map(value=><option key={value} value={value}>{t(`ai.source.${value}`)}</option>)}
        </select>
      </Field>
      {lexical && semantic && <Field label={t('ai.searchMode')}>
        <select value={mode} onChange={event=>setSelectedMode(event.currentTarget.value==='meaning'?'meaning':'text')}>
          <option value="text">{t('ai.searchByText')}</option>
          <option value="meaning">{t('ai.searchByMeaning')}</option>
        </select>
      </Field>}
      <button type="submit" className="btn primary" disabled={!draft.trim() || (mode==='meaning' && job.busy)}>
        <Icon name="search"/>{t('ai.search')}
      </button>
    </form>
    {showMeaning ? <div className="ai-results">
      <AiJobStatus busy={job.busy} error={job.error}/>
      {matches?.length===0 && <EmptyState icon="search" title={t('ai.searchEmpty')} hint={t('ai.searchEmptyHint')}/>}
      <ResultList items={matches??[]}/>
    </div> : (text && lexical) ? <Results endpoint={'/ai/search?'+query}/> :
      <EmptyState icon="search" title={t('ai.searchStart')} hint={t('ai.searchHint')}/>}
  </div>;
}
