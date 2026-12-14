import {useState} from 'react';
import {mcpGroupSchema,type McpGroup} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field,Loading,Notice} from '../../ui/components';
import {useResource} from '../../ui/hooks';

type Entry={name:string;group:McpGroup};

export function ToolCatalog(){
  const {t,locale,lookup}=useText();
  const [open,setOpen]=useState(false);
  const [group,setGroup]=useState<McpGroup>('read');
  const result=useResource<{items:Entry[]}>(open?'/admin/mcp/tools':null);
  const items=result.data?.items.filter(tool=>tool.group===group)
    .map(({name})=>({name,title:lookup('mcp.tool.'+name)??name}))
    .sort((a,b)=>a.title.localeCompare(b.title,locale));

  return <details className="mcp-catalog" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>{t('mcp.catalog')}</summary>
    {open&&(result.error?<><Notice error={result.error}/>
      <button type="button" className="btn" onClick={result.refresh}>{t('workspace.retry')}</button></>:
      items?<><Field label={t('mcp.group')}><select value={group}
        onChange={event=>setGroup(mcpGroupSchema.parse(event.currentTarget.value))}>
        {mcpGroupSchema.options.map(value=><option key={value} value={value}>{t(`mcp.${value}`)}</option>)}
      </select></Field>
      {items.length?<ul>{items.map(({name,title})=><li key={name}>
        {title!==name&&<span>{title}</span>}<code>{name}</code></li>)}</ul>:<p className="muted">{t('mcp.noTools')}</p>}
      </>:<Loading/>)}
  </details>;
}
