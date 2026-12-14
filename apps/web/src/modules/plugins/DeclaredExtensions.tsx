import {pluginText, type AppLocale, type PluginManifest } from '@taskcup/shared';
import { useText, type MessageKey } from '../../i18n';

const groups = [
  ['conditions','plugins.workflowConditions'],
  ['validators','plugins.workflowValidators'],
  ['postFunctions','plugins.workflowPostFunctions'],
  ['automationActions','plugins.automationActions'],
  ['scheduled','plugins.scheduledTriggers'],
  ['web','plugins.webTriggers'],
  ['queues','plugins.queues'],
] as const satisfies ReadonlyArray<readonly [string,MessageKey]>;

export function DeclaredExtensions({manifest}:{manifest:PluginManifest}) {
  const {t,locale}=useText();
  const process = manifest.kind==='remote'?manifest.process:undefined;
  const triggers = manifest.kind==='remote'?manifest.triggers:undefined;
  const remote={...process,...triggers};
  const callbacks=manifest.modules.flatMap(module=>[
    ...(module.uiData?[module.uiData]:[]),...Object.values(module.uiActions??{}),
  ]);
  const paths=[...new Set(callbacks)];
  return <>
    {!!manifest.fieldTypes?.length && <>
      <dt>{t('plugins.fieldTypes')}</dt><dd><ul>{manifest.fieldTypes.map(module=>
        <li key={module.key}>{pluginText(module.title, locale)}</li>)}</ul></dd>
    </>}
    {!!manifest.queryFunctions?.length && <>
      <dt>{t('plugins.queryFunctions')}</dt><dd><ul>{manifest.queryFunctions.map(module=>
        <li key={module.key}><code dir="ltr">{module.key}</code></li>)}</ul></dd>
    </>}
    {!!manifest.entities?.length && <>
      <dt>{t('plugins.entityStore')}</dt><dd><ul>{manifest.entities.map(entity=>
        <li key={entity.key}><code dir="ltr">{entity.key}</code></li>)}</ul></dd>
    </>}
    {manifest.kind==='remote' && manifest.objectStore && <>
      <dt>{t('plugins.objectStore')}</dt><dd><code dir="ltr">{manifest.objectStore.key}</code></dd>
    </>}
    {manifest.kind==='remote' && manifest.sqlStore && <>
      <dt>{t('plugins.sqlStore')}</dt><dd><ul>{manifest.sqlStore.migrations.flatMap(migration=>migration.steps.map((step,index)=>
        <li key={migration.version+':'+index}><code dir="ltr">{step.table}</code></li>))}</ul></dd>
    </>}
    {!!paths.length && <>
      <dt>{t('plugins.uiCallbacks')}</dt><dd><ul>{paths.map(path=><li key={path}><code dir="ltr">{path}</code></li>)}</ul></dd>
    </>}
    {!!manifest.uiModifications?.length && <>
      <dt>{t('plugins.formChanges')}</dt><dd><ul>{manifest.uiModifications.map(module=>
        <li key={module.key}>{pluginText(module.label, locale)??pluginText(module.description, locale)??module.key}</li>)}</ul></dd>
    </>}
    {groups.map(([key,label])=>{
      const declarations=remote[key];
      if (!declarations?.length) return null;
      return <Declaration key={key} label={label} declarations={declarations}/>;
    })}
  </>;
}

function Declaration({label,declarations}:{
  label:MessageKey;declarations:ReadonlyArray<{key:string;title?:{en:string} & Partial<Record<AppLocale,string>>}>;
}) {
  const {t,locale}=useText();
  return <><dt>{t(label)}</dt><dd><ul>{declarations.map(item=>
    <li key={item.key}>{pluginText(item.title, locale)??<code dir="ltr">{item.key}</code>}</li>
  )}</ul></dd></>;
}
