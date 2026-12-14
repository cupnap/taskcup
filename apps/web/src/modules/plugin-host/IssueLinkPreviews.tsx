import {createContext,useContext,useMemo,type ReactNode} from 'react';
import {externalEmbed,type Issue,type ResolvedPluginModule} from '@taskcup/shared';
import {ExternalPreview} from '../links/ExternalPreview';
import {usePluginTitle,useModules} from './PluginSlots';

const registry=createContext<ResolvedPluginModule[]>([]);

export function IssueLinkPreviewProvider({issue,children}:{issue:Issue;children:ReactNode}) {
  const items=useModules({slot:'issue.link',issueId:issue.id,projectId:issue.projectId},!issue.archivedAt);
  return <registry.Provider value={items}>{children}</registry.Provider>;
}

function urls(text:string) {
  const seen=new Map<string,URL>();
  for (const [raw] of text.matchAll(/https:\/\/[^\s<>"'()\[\]]{1,2040}/gu)) {
    const value=raw.replace(/[.,;!?]+$/,'');
    if (!URL.canParse(value)) continue;
    const url=new URL(value);
    if (url.username || url.password || url.protocol!=='https:') continue;
    seen.set(url.href,url);
    if (seen.size>=24) break;
  }
  return [...seen.values()];
}

export function IssueLinkPreviews({text}:{text:string}) {
  const items=useContext(registry);
  const title=usePluginTitle();
  const candidates=useMemo(()=>items.length && text.includes('https://')?urls(text):[],[items.length,text]);
  const matches=candidates.flatMap(url=>{
    if (!externalEmbed(url.href)) return [];
    const item=items.find(entry=>entry.link?.origin===url.origin && url.pathname.startsWith(entry.link.pathPrefix));
    return item?[{item,href:url.href}]:[];
  }).slice(0,8);
  return matches.map(({item,href})=><ExternalPreview key={href} url={href} title={title(item)} display="embed"/>);
}
