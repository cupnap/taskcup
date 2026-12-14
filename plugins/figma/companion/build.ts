import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {join} from 'node:path';
import {writeNotices} from '../../../scripts/third-party-notices.mjs';

const {FIGMA_COMPANION_ID:id,FIGMA_COMPANION_TASKCUP_ORIGIN:site,FIGMA_COMPANION_OUTPUT:output}=process.env;
if (!id || !/^\d{12,30}$/.test(id) || !site || !output)
  throw Error('Set FIGMA_COMPANION_ID, FIGMA_COMPANION_TASKCUP_ORIGIN and FIGMA_COMPANION_OUTPUT');
const taskcup=new URL(site);
if ((taskcup.protocol!=='https:' && !(taskcup.protocol==='http:' && ['localhost','127.0.0.1'].includes(taskcup.hostname))) ||
  taskcup.username || taskcup.password || taskcup.pathname!=='/' || taskcup.search || taskcup.hash)
  throw Error('Enter the Taskcup HTTPS origin');

const from=(file:string)=>readFileSync(new URL(file,import.meta.url),'utf8');
const design=stripTypeScriptTypes(from('../src/design.ts')).replace(/^export /gm,'');
const main=stripTypeScriptTypes(from('./code.ts')).replace(/^import .*\n/m,'');
mkdirSync(output,{recursive:true});
writeNotices(process.cwd(),output,{traverse:false,plugin:true});
writeFileSync(join(output,'code.js'),'const taskcupOrigin='+JSON.stringify(taskcup.origin)+';\n'+design+'\n'+main);
const localeTags=stripTypeScriptTypes(from('../../../packages/shared/src/modules/localization/locale-tags.ts')).replace(/^export /gm,'');
const copy=stripTypeScriptTypes(from('./copy.ts')).replace(/^import .*\n/m,'').replace(/^export /gm,'');
writeFileSync(join(output,'ui.html'),from('./ui.html').replace('/* __TASKCUP_COMPANION_LOCALIZATION__ */',()=>localeTags+'\n'+copy));
writeFileSync(join(output,'manifest.json'),JSON.stringify({
  id,name:'Taskcup Issue Link',api:'1.0.0',main:'code.js',ui:'ui.html',
  editorType:['figma','dev'],capabilities:['inspect'],documentAccess:'dynamic-page',networkAccess:{allowedDomains:['none']},
},null,2)+'\n');
