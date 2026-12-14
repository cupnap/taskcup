import {useId,useRef,useState} from 'react';
import {Link,useOutletContext} from 'react-router-dom';
import type {FormTemplate,Project,formTemplateSummarySchema} from '@taskcup/shared';
import {command} from '../../client';
import {useText} from '../../i18n';
import {useProjectEvents} from '../../realtime';
import {Badge,EmptyState,Loading,Notice} from '../../ui/components';
import {copyText} from '../../ui/editor/clipboard';
import {useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {Dialog} from '../issue-config/controls';
import {useIssueOptions,useLiveIssuePages} from '../issues/api';
import {More} from '../issues/common';
import {CollectorSnippet} from './CollectorSnippet';
import {ExportResponses,useLatestFormExport} from './ExportResponses';
import {formsPath,shareFormPath} from './paths';
import {TemplateEditor} from './TemplateEditor';

type TemplateAction = 'edit'|'remove'|'embed'|'export';
type Edit = {mode:'create'|'export';template?:undefined}|{mode:TemplateAction;template:FormTemplate}|{mode:'recent';id:string};
type TemplateSummary = ReturnType<typeof formTemplateSummarySchema.parse>;

export function ProjectForms() {
  const {t}=useText();
  const {project}=useOutletContext<{project:Project}>();
  const [version,refresh]=useState(0);
  const [selected,select]=useState<Edit>();
  const path=formsPath(project.id);
  const list=useLiveIssuePages<FormTemplate|TemplateSummary>(path,version);
  const title=useId();
  const add=useRef<HTMLButtonElement>(null);
  const canManage=!project.archived&&project.actions.includes('forms.manage');
  const {recent,remember}=useLatestFormExport(project.id);
  const options=useIssueOptions(canManage?project.id:undefined);
  const reload=()=>refresh(value=>value+1);
  const close=()=>select(undefined);
  useProjectEvents(project.id,event=>{
    if (event.type==='forms.template.changed') reload();
  },reload);
  function saved() {
    close();
    reload();
    window.requestAnimationFrame(()=>add.current?.focus({preventScroll:true}));
  }

  return <section className="forms-settings forms-stack" aria-labelledby={title}>
    <header className="forms-section-header">
      <div><h2 id={title}>{t('forms.title')}</h2>{canManage&&<p className="muted">{t('forms.settingsHint')}</p>}</div>
      {canManage&&<div className="forms-actions">
        <button ref={add} type="button" className="btn primary" disabled={!options.data}
          onClick={()=>select({mode:'create'})}><Icon name="plus"/>{t('forms.create')}</button>
        <button type="button" className="btn" aria-haspopup="dialog" onClick={()=>select({mode:'export'})}>
          <Icon name="download"/>{t('forms.exportResponses')}
        </button>
        {recent&&<button type="button" className="btn" aria-haspopup="dialog"
          onClick={()=>select({mode:'recent',id:recent})}>{t('forms.exportRecent')}</button>}
      </div>}
    </header>
    <Notice error={options.error??list.error}/>
    {!list.loaded&&!list.error&&<Loading/>}
    {list.loaded&&!list.items.length&&<EmptyState icon="template" title={t('forms.empty')} hint={t(canManage?'forms.emptyHint':'forms.browseEmpty')}/>}
    {!!list.items.length&&<ul className="forms-records">
      {list.items.map(item=>'fields' in item
        ? <TemplateRow key={item.id} item={item} manage={canManage} edit={mode=>select({mode,template:item})}/>
        : <li className="forms-record" key={item.id}>
          <div className="forms-record-main">
            <span className="forms-record-icon"><Icon name="template"/></span>
            <div><h3>{item.name}</h3>{item.description&&<p className="muted forms-description">{item.description}</p>}</div>
          </div>
        </li>)}
    </ul>}
    {list.hasMore&&<More busy={list.busy} more={list.more}/>}
    {(selected?.mode==='create'||selected?.mode==='edit')&&options.data&&canManage&&
      <TemplateEditor template={selected.mode==='edit'?selected.template:undefined} project={project} options={options.data}
        close={close} saved={saved}/>}
    {selected?.mode==='remove'&&canManage&&<RemoveTemplate template={selected.template} close={close} saved={saved}/>}
    {selected?.mode==='embed'&&<CollectorSnippet template={selected.template} close={close}/>}
    {canManage&&(selected?.mode==='export'||selected?.mode==='recent')&&
      <ExportResponses projectId={project.id} templates={list} remember={remember} close={close}
        initialTemplateId={selected.mode==='export'?selected.template?.id:undefined}
        initialJobId={selected.mode==='recent'?selected.id:undefined}/>}
  </section>;
}

function TemplateRow({item,manage,edit}:{
  item:FormTemplate;manage:boolean;edit:(mode:TemplateAction)=>void;
}) {
  const {t}=useText();
  const copy=useTask();
  return <li className="forms-record">
    <div className="forms-record-main">
      <span className="forms-record-icon"><Icon name={item.collector?'screen':'template'}/></span>
      <div>
        <h3>{item.name}</h3>
        {item.description&&<p className="muted forms-description">{item.description}</p>}
        <div className="forms-badges">
          <Badge text={t(item.collector?'forms.collectorTitle':`forms.access.${item.access}`)}/>
          {!item.enabled&&<Badge text={t('forms.disabled')}/>}
        </div>
      </div>
    </div>
    <div className="forms-record-controls">
      <div className="forms-actions">
        {item.enabled&&(item.collector
          ? <button type="button" className="btn" onClick={()=>edit('embed')}><Icon name="screen"/>{t('forms.embedCode')}</button>
          : <>
            <Link className="btn" to={shareFormPath(item.id)}>{t('forms.open')}<Icon name="arrow"/></Link>
            <button type="button" className="icon-btn" title={t('forms.copyLink')} aria-label={t('forms.copyLink')} disabled={copy.busy}
              onClick={()=>void copy.run(async()=>{
                await copyText(new URL(shareFormPath(item.id),window.location.origin).href);
              },'forms.linkCopied')}><Icon name="copy"/></button>
          </>)}
        {manage&&<>
          <button type="button" className="icon-btn" title={t('forms.exportTemplate',{name:item.name})}
            aria-label={t('forms.exportTemplate',{name:item.name})} aria-haspopup="dialog" onClick={()=>edit('export')}>
            <Icon name="download"/>
          </button>
          <button type="button" className="icon-btn" title={t('forms.edit')} aria-label={t('forms.edit')}
            onClick={()=>edit('edit')}><Icon name="settings"/></button>
          <button type="button" className="icon-btn forms-danger" title={t('forms.remove')} aria-label={t('forms.remove')}
            onClick={()=>edit('remove')}><Icon name="close"/></button>
        </>}
      </div>
      <Notice {...copy}/>
    </div>
  </li>;
}

function RemoveTemplate({template,close,saved}:{template:FormTemplate;close:()=>void;saved:()=>void}) {
  const {t}=useText();
  const task=useTask();
  return <Dialog title={t('forms.removeTitle',{name:template.name})} close={close} busy={task.busy}>
    <div className="forms-stack">
      <p>{t('forms.removeHint')}</p><Notice error={task.error}/>
      <div className="forms-actions forms-footer">
        <button type="button" className="btn" data-initial-focus onClick={close} disabled={task.busy}>{t('issues.cancel')}</button>
        <button type="button" className="btn forms-danger" disabled={task.busy} onClick={()=>void task.run(async()=>{
          await command(formsPath(template.projectId)+'/'+template.id+'?'+new URLSearchParams({version:String(template.version)}),'DELETE');
          saved();
        })}>{t('forms.remove')}</button>
      </div>
    </div>
  </Dialog>;
}
