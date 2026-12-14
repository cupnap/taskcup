import { open } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import {
  errorSchema, idSchema, pageResultSchema, pluginArchiveHardLimit, pluginArchiveUploadSchema, pluginChecksumSchema, pluginEnvironmentSchema, pluginInstallationSchema,
  pluginInstallUpdateSourceSchema, pluginKeySchema, pluginOperationSchema, pluginWorkflowUsageSchema, type PluginEnvironment, type PluginOperation,
} from '../packages/shared';

const usage='make plugin PLUGIN_ACTION=install|update|remove|list|enable|disable PLUGIN_ARCHIVE=ZIP_OR_URL PLUGIN_KEY=KEY PLUGIN_SHA256=HASH PLUGIN_CONSENT=1';
const base='/api/admin/plugins';

async function localArchive(source:string) {
  if (source==='-') {
    const chunks:Buffer[]=[];
    let size=0;
    for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
      size+=chunk.length;
      if (size>pluginArchiveHardLimit) throw Error('Provide a ZIP file up to 16 MiB');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks,size);
  }
  const file=await open(source,'r');
  try {
    const stat=await file.stat();
    if (!stat.isFile() || stat.size>pluginArchiveHardLimit) throw Error('Provide a ZIP file up to 16 MiB');
    return await file.readFile();
  } finally {await file.close();}
}

async function run() {
  const {PLUGIN_ACTION:action,PLUGIN_ARCHIVE:source,PLUGIN_KEY:key,PLUGIN_SHA256:hash,
    PLUGIN_CONSENT:consent,PLUGIN_UPDATE_URL,PLUGIN_UPDATE_KEY,PLUGIN_AUTO_UPDATE,PLUGIN_ENVIRONMENT,PLUGIN_PROJECT_IDS,
    TASKCUP_URL,TASKCUP_TOKEN,APP_ORIGIN}=process.env;
  if (!action || !['install','update','remove','list','enable','disable'].includes(action)) throw Error(usage);
  if (!/^trk_[A-Za-z0-9_-]{43}$/.test(TASKCUP_TOKEN??'') || !TASKCUP_URL && !APP_ORIGIN)
    throw Error('Set TASKCUP_TOKEN to a Taskcup administrator API token with system:admin and the scopes requested by the plugin and provide TASKCUP_URL');
  const origin=new URL(TASKCUP_URL??APP_ORIGIN!);
  const environment=PLUGIN_ENVIRONMENT ? pluginEnvironmentSchema.parse(PLUGIN_ENVIRONMENT) : undefined;
  if (!['https:','http:'].includes(origin.protocol) || origin.username || origin.password)
    throw Error('TASKCUP_URL must be an HTTP(S) Taskcup address');
  async function request(path:string,method='GET',input?:object|FormData) {
    const headers:Record<string,string>={authorization:'Bearer '+TASKCUP_TOKEN};
    if (input && !(input instanceof FormData)) headers['content-type']='application/json';
    const result=await fetch(new URL(path,origin),{method,headers,redirect:'error',
      signal:AbortSignal.timeout(45000),body:input instanceof FormData ? input : input && JSON.stringify(input)});
    const body:unknown=await result.json().catch(()=>undefined);
    if (!result.ok) {
      const parsed=errorSchema.safeParse(body);
      throw Error(parsed.success?parsed.data.error.code+': '+parsed.data.error.message:'Taskcup returned HTTP '+result.status);
    }
    return body;
  }
  async function catalog(wanted?:string,targetEnvironment?:PluginEnvironment) {
    const items=[];
    const params=new URLSearchParams({limit:'100'});
    if (targetEnvironment) params.set('environment',targetEnvironment);
    if (wanted) params.set(targetEnvironment?'applicationKey':'key',wanted);
    for (;;) {
      const page=pageResultSchema(pluginInstallationSchema).parse(await request(base+'?'+params));
      items.push(...page.items);
      if (!page.nextCursor) return items;
      params.set('cursor',page.nextCursor);
    }
  }
  if (action==='list') {
    for (const app of await catalog(undefined,environment))
      console.log(app.manifest.key+' '+app.manifest.version+' '+(app.environment??'production')+' '+(app.enabled?'enabled':'disabled'));
    return;
  }
  let operation:PluginOperation;
  if (action==='install' || action==='update') {
    if (!source) throw Error('Provide the plugin ZIP or its URL in PLUGIN_ARCHIVE');
    let archive:unknown;
    if (/^https?:\/\//i.test(source)) {
      const sha256=pluginChecksumSchema.safeParse(hash);
      if (!sha256.success) throw Error('Provide the expected SHA-256 in PLUGIN_SHA256 for URL downloads');
      archive=await request(base+'/archives/url','POST',{url:source,sha256:sha256.data});
    } else {
      const bytes=await localArchive(source);
      const form=new FormData();
      form.append('file',new Blob([new Uint8Array(bytes)],{type:'application/zip'}),'plugin.zip');
      archive=await request(base+'/archives','POST',form);
    }
    const {manifest,archiveId,sha256}=pluginArchiveUploadSchema.parse(archive);
    if (!manifest || !sha256) throw Error('The ZIP must include manifest.json');
    if (hash && hash!==sha256) throw Error('The plugin archive SHA-256 differs from PLUGIN_SHA256');
    console.log(manifest.key+' '+manifest.version+' SHA-256 '+sha256);
    console.log(JSON.stringify(manifest,null,2));
    if (consent!=='1') throw Error('Set PLUGIN_CONSENT=1 to confirm installation after reviewing the manifest');
    const [current]=await catalog(manifest.key,environment??'production');
    if (action==='update' && !current) throw Error('The plugin is unavailable');
    if (action==='install' && current) throw Error('The plugin is already installed. Use update');
    const initialUpdateSource=PLUGIN_UPDATE_URL || PLUGIN_UPDATE_KEY || PLUGIN_AUTO_UPDATE==='1' ? pluginInstallUpdateSourceSchema.parse({
      url:PLUGIN_UPDATE_URL,publicKey:PLUGIN_UPDATE_KEY,enabled:PLUGIN_AUTO_UPDATE==='1',
    }) : undefined;
    if (action!=='install' && initialUpdateSource) throw Error('Configure update sources at installation or in Taskcup administration');
    const projects=PLUGIN_PROJECT_IDS?.split(',').map(value=>idSchema.parse(value.trim()));
    operation=pluginOperationSchema.parse(await request(base,'POST',{
      manifest,archiveId,sha256,consent:true,expectedVersion:current?.manifest.version,
      projectIds:current?current.projects?.map(project=>project.id):projects,initialUpdateSource,environment,
    }));
  } else {
    const parsed=pluginKeySchema.safeParse(key);
    if (!parsed.success) throw Error('Provide a valid PLUGIN_KEY');
    const [current]=await catalog(parsed.data,environment);
    if (!current) throw Error('The plugin is unavailable');
    const path=base+'/'+current.key;
    if (action==='remove') {
      const params=new URLSearchParams({limit:'100'});
      for (;;) {
        const page=pageResultSchema(pluginWorkflowUsageSchema).parse(await request(path+'/workflow-usage?'+params));
        for (const item of page.items) {
          console.log('Workflow using plugin: '+item.schemeName+' / '+item.workflowName+(item.draft?' (draft)':''));
        }
        if (!page.nextCursor) break;
        params.set('cursor',page.nextCursor);
      }
      if (consent!=='1') throw Error('Set PLUGIN_CONSENT=1 to confirm removal');
    }
    operation=pluginOperationSchema.parse(await (action==='remove'
      ? request(path,'DELETE',{confirm:true,expectedVersion:current.manifest.version})
      : request(path,'PATCH',{enabled:action==='enable',expectedVersion:current.manifest.version})));
  }
  const by=Date.now()+120000;
  while (operation.status==='pending' && Date.now()<by) {
    await delay(500);
    operation=pluginOperationSchema.parse(await request(base+'/operations/'+operation.id));
  }
  if (operation.status!=='done') throw Error((operation.errorCode??operation.status)+' ('+operation.id+')');
  console.log((operation.applicationKey??operation.key)+' '+operation.event+' ('+operation.id+')');
}

void run().catch((error:unknown)=>{
  console.error(error instanceof Error ? error.message : 'Plugin command failed');
  process.exitCode=1;
});
