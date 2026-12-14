import {pluginModuleTitle} from '@taskcup/shared';
import { useEffect, useRef, useState } from 'react';
import { pluginEnvironmentSchema, pluginInstallSchema, pluginPreviewSchema, type PluginManifest, type Project } from '@taskcup/shared';
import { RequestError, send } from '../../client';
import { useText } from '../../i18n';
import { FilePicker } from '../../ui/FilePicker';
import { Badge, Field, Input, Notice } from '../../ui/components';
import { usePages, useTask } from '../../ui/hooks';
import { adminPath, pluginDescription, uploadArchive, type Installation, type InstallationProject, type Operation } from './admin-api';
import { DeclaredExtensions } from './DeclaredExtensions';

export function Install({current, siteAdmin, cancel, accepted}:{current?:Installation;siteAdmin:boolean;cancel:()=>void;accepted:(op:Operation)=>void}) {
  const {t,locale}=useText();
  const task=useTask();
  const [file,setFile]=useState<File>();
  const [bundle,setBundle]=useState<File>();
  const [staged,setStaged]=useState<{archiveId:string;sha256:string}>();
  const [url,setUrl]=useState('');
  const [manifest,setManifest]=useState<PluginManifest>();
  const [archive,setArchive]=useState<File>();
  const [preferredScope,setScope]=useState(current?.projects || !siteAdmin ? 'projects' : 'site');
  const [environment,setEnvironment]=useState(current?.environment??'production');
  const scope=environment==='production'?preferredScope:'projects';
  const [selected,select]=useState<InstallationProject[]>(current?.projects??[]);
  const [updateUrl,setUpdateUrl]=useState('');
  const [updateKey,setUpdateKey]=useState('');
  const [autoUpdate,setAutoUpdate]=useState(false);
  const heading=useRef<HTMLHeadingElement>(null);
  useEffect(()=>heading.current?.focus(),[manifest]);
  const projects=usePages<Project>(manifest && !current && scope==='projects'?'/projects':null);
  const eligible=projects.items.filter(p=>!p.archived && p.actions.includes('project.members.manage') &&
    (!manifest?.events.length || p.actions.includes('webhook.project.manage')));
  const projectScope=scope==='site'?null:selected;
  const missingProjects=scope==='projects' && !selected.length;
  const canSetUpdateSource=!!staged && siteAdmin;
  const settingUpdateSource=canSetUpdateSource && (autoUpdate || !!updateUrl.trim() || !!updateKey.trim());
  async function preview() {
    let next:PluginManifest;
    if (bundle) {
      const candidate=await uploadArchive(bundle);
      if (!candidate.manifest || !candidate.sha256) throw new RequestError('PLUGIN_BUNDLE_MANIFEST',400);
      next=candidate.manifest;
      setStaged({archiveId:candidate.archiveId,sha256:candidate.sha256});
    } else if (file) {
      if (file.size>65536) throw new RequestError('PLUGIN_MANIFEST',400);
      let manifest:unknown;
      try {manifest=JSON.parse(await file.text());} catch {throw new RequestError('PLUGIN_MANIFEST',400);}
      next=await send<PluginManifest>(adminPath+'/preview','POST',pluginPreviewSchema,{manifest});
    } else next=await send<PluginManifest>(adminPath+'/preview','POST',pluginPreviewSchema,{url:url.trim()});
    if (current && (next.key!==current.manifest.key || next.version===current.manifest.version))
      throw new RequestError('PLUGIN_UPDATE_KEY',400);
    if (!bundle) setStaged(undefined);
    setManifest(next);
  }
  async function install() {
    if (!manifest) return;
    const packageData=staged ?? (manifest.kind==='static' && archive ? await uploadArchive(archive) : undefined);
    const job=await send<Operation>(adminPath,'POST',pluginInstallSchema,{
      manifest,projectIds:projectScope?.map(p=>p.id),archiveId:packageData?.archiveId,sha256:packageData?.sha256,
      expectedVersion:current?.manifest.version,consent:true,environment,
      initialUpdateSource:settingUpdateSource?{url:updateUrl.trim(),publicKey:updateKey.trim(),enabled:autoUpdate}:undefined,
    });
    accepted(job);
  }
  return <section className="panel plugin-editor">
    <h2 tabIndex={-1} ref={heading}>{t(manifest?'plugins.review':current?'plugins.update':'plugins.install')}</h2>
    {!manifest ? <form className="stack" onSubmit={e=>{e.preventDefault();void task.run(preview);}}>
      <FilePicker accept=".zip,application/zip" label={t('plugins.archive')} testId="plugin-bundle" hint="plugins.bundleHelp"
        buttonLabel={t('plugins.selectArchive')} files={bundle?[bundle]:undefined}
        disabled={!!file || !!url || task.busy} onFiles={files=>setBundle(files[0])}/>
      <div className="plugin-or">{t('plugins.or')}</div>
      <FilePicker accept=".json,application/json" label={t('plugins.file')} testId="plugin-manifest-file"
        files={file?[file]:undefined} disabled={!!bundle || !!url || task.busy} onFiles={files=>setFile(files[0])}/>
      <div className="plugin-or">{t('plugins.or')}</div>
      <Input type="url" label={t('plugins.url')} data-testid="plugin-manifest-url" value={url} disabled={!!bundle || !!file || task.busy}
        onChange={e=>setUrl(e.target.value)} maxLength={2048}/>
      <Notice error={task.error}/>
      <div className="button-row">
        <button className="btn primary" data-testid={bundle?'plugin-bundle-preview':'plugin-preview'}
          disabled={task.busy || (!bundle && !file && !url.trim())}>{t(bundle?'plugins.previewArchive':'plugins.preview')}</button>
        <button className="btn" type="button" disabled={task.busy} onClick={cancel}>{t('workspace.cancel')}</button>
      </div>
    </form> : <form className="stack" onSubmit={e=>{e.preventDefault();void task.run(install);}}>
      <div className="plugin-identity">
        <strong>{t('plugins.reviewVersion',{name:manifest.name,version:manifest.version})}</strong>
        <code dir="ltr">{manifest.key}</code><span>{t('plugins.by',{author:manifest.author})}</span>
        {current?.environment && current.environment!=='production' && <Badge variant="neutral" text={t(`plugins.environment.${current.environment}`)}/>}
        {manifest.description && <p>{pluginDescription(manifest,locale)}</p>}
      </div>
      <ManifestGrants manifest={manifest} current={current} checksum={staged?.sha256}/>
      {!current && siteAdmin && <Field label={t('plugins.deployEnvironment')}><select value={environment}
        onChange={event=>{
          const selected=pluginEnvironmentSchema.safeParse(event.target.value);
          if (selected.success) setEnvironment(selected.data);
        }}>
        {pluginEnvironmentSchema.options.map(value=><option key={value} value={value}>{t(`plugins.environment.${value}`)}</option>)}
      </select></Field>}
      {!current && siteAdmin && environment==='production' && <Field label={t('plugins.scope')}><select data-testid="plugin-scope" value={scope}
        onChange={e=>setScope(e.target.value)}>
        <option value="site">{t('plugins.site')}</option>
        <option value="projects">{t('plugins.projects')}</option>
      </select></Field>}
      {!current && environment!=='production' && <p className="muted">{t('plugins.environmentScopeHelp')}</p>}
      {!current && scope==='projects' && <fieldset className="plugin-projects">
        <legend>{t('plugins.choose')}</legend>
        {eligible.map(p=><label key={p.id}>
          <input type="checkbox" data-testid={'plugin-project-'+p.id}
            checked={selected.some(item=>item.id===p.id)}
            onChange={e=>{
              const checked=e.target.checked;
              select(items=>checked?[...items,{id:p.id,key:p.key}]:items.filter(item=>item.id!==p.id));
            }}/>
          {t('plugins.projectOption',{key:p.key,name:p.name})}
        </label>)}
        {projects.hasMore && <button className="text-btn" type="button" disabled={projects.busy} onClick={projects.more}>{t('workspace.more')}</button>}
        {projects.loaded && !eligible.length && <small>{t('plugins.noProjects')}</small>}
      </fieldset>}
      <Notice error={projects.error}/>
      <ScopeSummary projects={projectScope}/>
      {canSetUpdateSource && <details className="plugin-install-updates" onInvalid={event=>{event.currentTarget.open=true;}}>
        <summary>{t('plugins.autoUpdates')}</summary>
        <div className="stack">
          <Input label={t('plugins.updateArchiveUrl')} type="url" maxLength={2048} value={updateUrl}
            onChange={event=>setUpdateUrl(event.target.value)} required={settingUpdateSource} disabled={task.busy}/>
          <Input label={t('plugins.updatePublicKey')} maxLength={43} pattern="[A-Za-z0-9_-]{43}" value={updateKey}
            onChange={event=>setUpdateKey(event.target.value)} required={settingUpdateSource} disabled={task.busy}
            hint="plugins.updatePublicKeyHelp"/>
          <label className="plugin-update-toggle">
            <input type="checkbox" checked={autoUpdate} onChange={event=>setAutoUpdate(event.target.checked)} disabled={task.busy}/>
            {t('plugins.autoUpdatesEnabled')}
          </label>
        </div>
      </details>}
      {manifest.kind==='static' && !staged && <FilePicker testId="plugin-archive" accept=".zip,application/zip"
        label={t('plugins.archive')} hint="plugins.archiveHelp" files={archive?[archive]:undefined}
        disabled={task.busy} onFiles={files=>setArchive(files[0])}/>}
      <Notice error={task.error}/>
      <div className="button-row">
        <button className="btn primary" data-testid="plugin-consent" disabled={task.busy || (manifest.kind==='static'&&!archive&&!staged) ||
          missingProjects || settingUpdateSource && (!updateUrl.trim() || !updateKey.trim())}>
          {t(current?'plugins.approveUpdate':'plugins.approve')}</button>
        <button className="btn" type="button" disabled={task.busy} onClick={cancel}>{t('workspace.cancel')}</button>
      </div>
    </form>}
  </section>;
}

function ManifestGrants({manifest, current, checksum}:{manifest:PluginManifest;current?:Installation;checksum?:string}) {
  const {t,locale,lookup}=useText();
  return <dl className="plugin-grants">
    {checksum && <><dt>{t('plugins.checksum')}</dt><dd><code dir="ltr" data-testid="plugin-checksum">{checksum}</code></dd></>}
    {manifest.kind==='remote' && <><dt>{t('plugins.origin')}</dt><dd>{manifest.baseUrl}</dd></>}
    <dt>{t('plugins.requested')}</dt><dd>{manifest.scopes.length ? <ul>{manifest.scopes.map(scope=><li key={scope}>
      <strong>{t(`integrations.${scope}`)}</strong>
      <small>{t(`plugins.scopeHelp.${scope}`)}</small>
      {current && !current.manifest.scopes.includes(scope) && <Badge variant="live" text={t('plugins.additional')}/>}
    </li>)}</ul> : t('plugins.none')}</dd>
    <dt>{t('plugins.events')}</dt><dd>{manifest.events.length ? <ul>{manifest.events.map(event=><li key={event}>
      {lookup('webhooks.event.'+event)} <code dir="ltr">{event}</code>
    </li>)}</ul> : t('plugins.none')}</dd>
    <dt>{t('plugins.modules')}</dt><dd>{manifest.modules.length ? <ul>{manifest.modules.map(module=><li key={module.key}>
      <strong>{pluginModuleTitle(module.title, locale)}</strong> <small>{t(`plugins.${module.slot}`)}</small>
      {module.condition?.projectId && <small>{t('plugins.projectCondition',{id:module.condition.projectId})}</small>}
      {module.condition?.issueTypeId && <small>{t('plugins.typeCondition',{id:module.condition.issueTypeId})}</small>}
    </li>)}</ul> : t('plugins.none')}</dd>
    <DeclaredExtensions manifest={manifest}/>
  </dl>;
}

export function ScopeSummary({projects}:{projects:InstallationProject[]|null}) {
  const {t}=useText();
  if (projects && !projects.length) return null;
  return <small className="plugin-scope">{projects ?
    t('plugins.scopeProjects',{keys:projects.map(p=>p.key).sort().join(', ')}) : t('plugins.scopeSite')}</small>;
}
