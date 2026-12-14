import {execFileSync} from 'node:child_process';
import {appendFileSync,copyFileSync,globSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {writeNotices} from '../scripts/third-party-notices.mjs';
import {isId,safeHttps,taskcupOrigin} from './shared/taskcup.ts';

const here=dirname(fileURLToPath(import.meta.url));
const modes=['gmail','outlook','vscode'];
const targets=process.argv.slice(2);
if (!targets.length) targets.push(...modes);
for (const mode of new Set(targets)) {
  if (!modes.includes(mode)) throw new Error('Unknown Taskcup client target');
  build(mode);
}

function origin(key:string) {
  try {return taskcupOrigin(process.env[key]??'');}
  catch {throw new Error('Set '+key+' to the HTTPS origin of Taskcup');}
}

function https(key:string,directory=false) {
  const href=safeHttps(process.env[key]??'');
  if (!href || /[?&#]/.test(href)) throw new Error('Set '+key+' to the HTTPS '+(directory?'asset directory':'icon URL'));
  return directory?href.replace(/\/$/,''):href;
}

function client(key:string) {
  const value=process.env[key];
  if (!isId(value)) throw new Error('Set '+key+' to the public Taskcup OAuth client ID');
  return value;
}

function build(mode:string) {
  const dir=resolve(here,mode),out=resolve(here,'dist',mode);
  const copy=(name:string)=>copyFileSync(resolve(dir,name),resolve(out,name));
  const render=(name:string,values:Record<string,string>)=>{
    let content=readFileSync(resolve(dir,name),'utf8');
    for (const [key,value] of Object.entries(values)) content=content.replaceAll(key,value);
    writeFileSync(resolve(out,name),content);
  };
  const env={...process.env};
  if (mode==='gmail') {
    env.TASKCUP_GMAIL_ORIGIN=origin('TASKCUP_GMAIL_ORIGIN');
    env.TASKCUP_GMAIL_CLIENT_ID=client('TASKCUP_GMAIL_CLIENT_ID');
    https('TASKCUP_GMAIL_ICON');
  } else if (mode==='outlook') {
    env.TASKCUP_OUTLOOK_ORIGIN=origin('TASKCUP_OUTLOOK_ORIGIN');
    env.TASKCUP_OUTLOOK_CLIENT_ID=client('TASKCUP_OUTLOOK_CLIENT_ID');
    https('TASKCUP_OUTLOOK_ADDIN_BASE',true);
  }
  execFileSync('pnpm',['--dir',resolve(here,'../apps/web'),'exec','vite','build','--config',resolve(here,'vite.config.ts'),'--mode',mode],
    {stdio:'inherit',env});
  writeNotices(resolve(here,'../apps/web'),out,{traverse:false,bundle:mode==='outlook'?['vite']:[]});
  if (mode==='gmail') {
    const source=resolve(out,'taskcup.js'),gas=resolve(out,'taskcup.gs');
    renameSync(source,gas);
    // Apps Script discovers global declarations referenced by the manifest and cards.
    for (const name of ['taskcupHome','taskcupMessage','taskcupProjects','taskcupSubmit','taskcupCallback','taskcupDisconnect']) {
      appendFileSync(gas,'\nfunction '+name+'(event) { return TaskcupGmail.'+name+'(event); }\n');
    }
    copyFileSync(resolve(here,'icons','icon-128.png'),resolve(out,'icon-128.png'));
    render('appsscript.json',{TASKCUP_ORIGIN:env.TASKCUP_GMAIL_ORIGIN!,TASKCUP_ICON:https('TASKCUP_GMAIL_ICON')});
    console.log('Register a distributed Gmail OAuth app in Taskcup with authentication method none and scopes read, write, offline_access.');
    console.log('Gmail redirect: https://script.google.com/macros/d/<script-id>/usercallback');
  } else if (mode==='outlook') {
    const base=https('TASKCUP_OUTLOOK_ADDIN_BASE',true);
    for (const size of [16,32,64,80,128]) copyFileSync(resolve(here,'icons','icon-'+size+'.png'),resolve(out,'icon-'+size+'.png'));
    render('manifest.xml',{TASKCUP_ORIGIN:env.TASKCUP_OUTLOOK_ORIGIN!,ADDIN_BASE:base});
    console.log('Register a distributed Outlook OAuth app in Taskcup with authentication method none and scopes read and write.');
    console.log('Outlook redirect: '+base+'/dialog.html');
  } else if (mode==='vscode') {
    for (const name of ['package.json', ...globSync('package.nls*.json', {cwd: dir})]) copy(name);
    execFileSync('pnpm',['dlx','@vscode/vsce@3.6.2','package','--no-dependencies','--allow-missing-repository',
      '--out','taskcup.vsix'],{cwd:out,stdio:'inherit'});
    console.log('VS Code extension: clients/dist/vscode/taskcup.vsix');
  }
}
