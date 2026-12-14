import {pluginModuleTitle} from '@taskcup/shared';
import {createContext,useCallback,useContext,useEffect,useLayoutEffect,useRef,useState,type ReactNode} from 'react';
import {NavLink,useLocation,useNavigate,useParams} from 'react-router-dom';
import {pluginFrameLoadedSchema,type Page,type PluginSlot,type ResolvedPluginModule} from '@taskcup/shared';
import {useSession} from '../../session';
import {get,pluginRemoteTicket,pluginRequest,RequestError} from '../../client';
import {useText} from '../../i18n';
import {Loading,Notice,Title} from '../../ui/components';
import {IssueDialog} from '../issues/common';
import {readPluginMessage} from './bridge';
import {PluginUiKit} from './UiKit';
import './style.css';

type SlotProps={slot:PluginSlot; projectId?:string; issueId?:string; issueKey?:string; launch?:string};
const IssueModules=createContext<ResolvedPluginModule[]|undefined>(undefined);

function useModuleList({slot,projectId,issueId}:SlotProps,{enabled=true,includeIssueSlots=false}={}) {
  const params=new URLSearchParams({slot});
  if (projectId) params.set('projectId',projectId);
  if (issueId) params.set('issueId',issueId);
  if (includeIssueSlots) params.set('includeIssueSlots','1');
  const allowed=useSession().user?.actions?.includes('plugins.view')===true;
  const path='/plugins/modules?'+params;
  const [state,set]=useState<{path:string;items:ResolvedPluginModule[];error?:string}>();
  useEffect(()=>{
    if (!enabled || !allowed) return;
    let active=true;
    let pending=false;
    async function load(){
      if (!active || pending) return;
      pending=true;
      try {
        const items:ResolvedPluginModule[]=[];
        let cursor:string|null=null;
        do {
          const result:Page<ResolvedPluginModule>=await get(path+(cursor?'&cursor='+encodeURIComponent(cursor):''));
          items.push(...result.items);
          cursor=result.nextCursor;
        } while (active && cursor);
        if (active) set({path,items});
      } catch (error) {
        if (active) set({path,items:[],error:error instanceof RequestError?error.code:'UNKNOWN'});
      } finally { pending=false; }
    }
    // Start after the host's first paint. Rendering the card never waits for a plugin request.
    let painted=0;
    const first=requestAnimationFrame(()=>{painted=requestAnimationFrame(()=>void load());});
    const poll=window.setInterval(()=>{if (!document.hidden) void load();},15000);
    window.addEventListener('focus',load);
    window.addEventListener('taskcup:plugins-changed',load);
    return ()=>{
      active=false; cancelAnimationFrame(first); cancelAnimationFrame(painted); window.clearInterval(poll);
      window.removeEventListener('focus',load); window.removeEventListener('taskcup:plugins-changed',load);
    };
  },[allowed,enabled,path]);
  return enabled && allowed && state?.path===path ? state : undefined;
}

export function useModules(context:SlotProps,enabled=true) {
  const shared=useContext(IssueModules);
  const inShared=shared!==undefined && context.slot.startsWith('issue.');
  const result=useModuleList(context,{enabled:enabled && !inShared});
  if (!enabled) return [];
  return inShared?shared.filter(item=>item.slot===context.slot):result?.items??[];
}

export function IssuePluginModules({issueId,projectId,children}:{issueId?:string;projectId:string;children:ReactNode}) {
  const result=useModuleList({slot:'issue.panel',issueId,projectId},{enabled:!!issueId,includeIssueSlots:true});
  return <IssueModules.Provider value={result?.items??[]}>{children}</IssueModules.Provider>;
}

export function PluginFrame({item,context}:{item:ResolvedPluginModule;context:SlotProps}) {
  const showTitle=context.slot!=='global.page' && context.slot!=='issue.fullscreen';
  const title=usePluginTitle()(item);
  return item.ui?<PluginUiKit item={item} title={title} showTitle={showTitle} context={context}/>
    :<PluginIFrame item={item} context={context} showTitle={showTitle}/>;
}

export function usePluginTitle() {
  const {t,locale}=useText();
  return (item:ResolvedPluginModule)=>{
    const title=pluginModuleTitle(item.title,locale);
    return item.environment && item.environment!=='production'
      ? t('plugin-host.environmentTitle',{title,environment:t(`plugins.environment.${item.environment}`)})
      : title;
  };
}

function PluginIFrame({item,context,showTitle}:{item:ResolvedPluginModule;context:SlotProps;showTitle:boolean}) {
  const {locale,t,errorText}=useText();
  const title=usePluginTitle()(item);
  const nav=useNavigate();
  const search=useLocation().search;
  const ref=useRef<HTMLIFrameElement>(null);
  const [height,resize]=useState(170);
  const [ready,setReady]=useState(false);
  const [failed,setFailed]=useState(false);
  const [attempt,retry]=useState(0);
  const [flag,setFlag]=useState('');
  const [dialog,setDialog]=useState<{title:string;text:string}>();
  const [external,setExternal]=useState<{href:string;hostname:string;label:string}>();
  const contextRequested=useRef(false);
  const frameContext=useCallback(()=>{
    const theme=document.documentElement.dataset.theme;
    const launch=context.launch ?? new URLSearchParams(search).get('plugin-'+item.pluginKey);
    // Older plugin frames read the two-value language field. Current frames read locale.
    // eslint-disable-next-line localization/bilingual-dictionary -- Legacy frame protocol.
    const language = locale === 'ru' ? 'ru' : 'en';
    return {issueId:context.issueId,issueKey:context.issueKey,projectId:context.projectId,language,locale,
      ...(launch && launch.length<=2048 && {launch}),
      theme:theme==='dark' || (theme!=='light' && window.matchMedia('(prefers-color-scheme: dark)').matches)?'dark':'light',
      width:ref.current?.clientWidth,height:ref.current?.clientHeight,contextToken:item.contextToken};
  },[context.issueId,context.issueKey,context.projectId,context.launch,locale,item.contextToken,item.pluginKey,search]);
  useEffect(()=>{
    const frame=ref.current;
    if (!frame || !ready) return;
    const notify=()=>{
      if (contextRequested.current) frame.contentWindow?.postMessage({type:'contextChanged',data:frameContext()},'*');
    };
    notify();
    const media=window.matchMedia('(prefers-color-scheme: dark)');
    const theme=new MutationObserver(notify);
    const size=new ResizeObserver(notify);
    media.addEventListener('change',notify);
    theme.observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']});
    size.observe(frame);
    return ()=>{media.removeEventListener('change',notify);theme.disconnect();size.disconnect();};
  },[ready,frameContext]);
  useEffect(()=>{
    if (ready || failed) return;
    const timeout=window.setTimeout(()=>setFailed(true),8000);
    return ()=>window.clearTimeout(timeout);
  },[attempt,ready,failed]);
  useLayoutEffect(()=>{
    const onMessage=async (event:MessageEvent)=>{
      const target=ref.current?.contentWindow;
      if (target && event.source===target && pluginFrameLoadedSchema.safeParse(event.data).success) {
        setReady(true);
        return;
      }
      const message=readPluginMessage(target??null,event);
      if (!message || !target) return;
      setReady(true);
      const reply=(payload:object)=>{
        if (target===ref.current?.contentWindow) target.postMessage({id:message.id,type:'response',...payload},'*');
      };
      try {
        let data:unknown;
        switch (message.type) {
          case 'context': contextRequested.current=true; data=frameContext(); break;
          case 'resize': resize(message.height); break;
          case 'flag': setFlag(message.text); break;
          case 'dialog': setDialog({title:message.title,text:message.text}); break;
          case 'navigate': void nav(message.path); break;
          case 'external': {
            if (!item.externalOrigin) throw new RequestError('FORBIDDEN',403);
            const target=new URL(message.path,item.externalOrigin);
            if (target.origin!==item.externalOrigin) throw new RequestError('INVALID_INPUT',400);
            setExternal({href:target.href,hostname:target.hostname,label:message.label});
            break;
          }
          case 'remote': {
            if (!item.externalOrigin) throw new RequestError('FORBIDDEN',403);
            data=await pluginRemoteTicket(item.installationId,item.bridgeGrant,message.operation);
            break;
          }
          case 'request': {
            if (message.body!==undefined && (message.method==='GET' || (JSON.stringify(message.body)?.length??Infinity)>100_000))
              throw new RequestError('INVALID_INPUT',400);
            data=await pluginRequest(item.installationId,item.bridgeGrant,message.path,message.method,message.body);
            break;
          }
        }
        reply({ok:true,data});
      } catch (cause) {
        const code=cause instanceof RequestError ? cause.code : 'INVALID_INPUT';
        reply({ok:false,error:{code,message:errorText(code),status:cause instanceof RequestError ? cause.status : 400}});
      }
    };
    window.addEventListener('message',onMessage);
    return ()=>window.removeEventListener('message',onMessage);
  },[frameContext,item.installationId,item.bridgeGrant,item.externalOrigin,nav,errorText]);
  // Static assets admit only Taskcup ancestors. Remote relays and all children have opaque origins.
  const sandbox='allow-scripts allow-forms allow-popups'+(item.staticRelay?' allow-same-origin':'');
  return <section className={context.slot==='issue.fullscreen'?'plugin-module plugin-fullscreen':'plugin-module'}>
    {showTitle && <h3>{title}</h3>}
    {failed ? <div className="plugin-frame-error" role="status">{t('plugin-host.unavailable')}
      <button className="text-btn" type="button" onClick={()=>{contextRequested.current=false;setFailed(false);setReady(false);retry(n=>n+1);}}>{t('plugin-host.unavailableRetry')}</button>
    </div> : <iframe key={attempt} ref={ref} title={title} src={item.url}
      sandbox={sandbox} referrerPolicy="no-referrer" style={{height}} onError={()=>setFailed(true)}/>}
    {flag && <p role="status">{flag}</p>}
    {external && <a className="btn" href={external.href} target="_blank" rel="noopener noreferrer"
      onClick={()=>setExternal(undefined)}>{t('plugin-host.externalLink',{label:external.label,hostname:external.hostname})}</a>}
    {dialog && <IssueDialog title={dialog.title} close={()=>setDialog(undefined)}><p>{dialog.text}</p></IssueDialog>}
  </section>;
}

export function PluginSlots(context:SlotProps) {
  const items=useModules(context);
  const {t}=useText();
  const title=usePluginTitle();
  const [selected,select]=useState('');
  if (!items.length) return null;
  if (context.slot==='issue.action') {
    const item=items.find(m=>m.installationId+'/'+m.key===selected);
    return <><details className="plugin-action-menu"><summary className="btn issue-small-button">{t('plugin-host.issueActions')}</summary>
      <div>{items.map(m=><button type="button" className="text-btn" key={m.installationId+'/'+m.key}
        onClick={()=>select(m.installationId+'/'+m.key)}>{title(m)}</button>)}</div></details>
      {item && <IssueDialog title={title(item)} close={()=>select('')}><PluginFrame item={item} context={context}/></IssueDialog>}</>;
  }
  if (context.slot==='issue.glance') return <div className="plugin-glances">{items.map(item=>
    <PluginGlance key={item.url} item={item} context={context}/>)}</div>;
  if (context.slot==='issue.fullscreen') return <div className="plugin-fullscreen-links">{items.map(item=>
    <NavLink className="btn issue-small-button" key={item.url}
      to={`/plugins/issue/${context.issueKey}/${item.installationId}/${item.key}`}>{title(item)}</NavLink>
  )}</div>;
  return <>{items.map(item=><PluginFrame key={item.installationId+'/'+item.key+'/'+item.url} item={item} context={context}/>)}</>;
}

function PluginGlance({item,context}:{item:ResolvedPluginModule;context:SlotProps}) {
  const title=usePluginTitle()(item);
  const [open,setOpen]=useState(false);
  return <details className="plugin-glance" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>{title}</summary>
    {open && <PluginFrame item={item} context={context}/>}
  </details>;
}

const globalContext={slot:'global.page'} as const;
export function GlobalPageLinks() {
  const {t}=useText();
  const title=usePluginTitle();
  const items=useModules(globalContext);
  return items.length ? <nav className="plugin-page-links" aria-label={t('plugin-host.globalPages')}>
    {items.map(item=><NavLink key={item.url} to={`/plugins/pages/${item.installationId}/${item.key}`}>{title(item)}</NavLink>)}
  </nav> : null;
}

export function GlobalPluginPage() {
  return <PluginPage context={globalContext} fallback="/plugins"/>;
}

export function PluginPage({context,fallback}:{context:SlotProps;fallback:string}) {
  const {installation,moduleKey}=useParams();
  const {t}=useText();
  const title=usePluginTitle();
  const allowed=useSession().user?.actions?.includes('plugins.view');
  const list=useModuleList(context);
  const item=list?.items.find(module=>module.installationId===installation && module.key===moduleKey);
  if (!allowed) return <Notice error="NOT_FOUND"/>;
  if (!list) return <Loading/>;
  if (!item) return <Notice error={list.error??'NOT_FOUND'}/>;
  return <section className="plugin-page">
    <Title title={title(item)}><NavLink to={fallback}>{t('plugin-host.back')}</NavLink></Title>
    <PluginFrame key={item.url} item={item} context={context}/>
  </section>;
}

export function PluginProjectTabs({projectId}:{projectId:string}) {
  const items=useModules({slot:'project.tab',projectId});
  const title=usePluginTitle();
  return <>{items.map(m=><NavLink end key={m.installationId+'/'+m.key}
    to={'/projects/'+projectId+'/plugins/'+m.installationId+'/'+m.key}>{title(m)}</NavLink>)}</>;
}

export function PluginProjectPage() {
  const {id:projectId,installation,moduleKey}=useParams();
  const context:SlotProps={slot:'project.tab',projectId};
  const items=useModules(context);
  const item=items.find(m=>m.installationId===installation && m.key===moduleKey);
  return item ? <PluginFrame key={item.url} item={item} context={context}/> : null;
}
