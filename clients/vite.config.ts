import {dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const here=dirname(fileURLToPath(import.meta.url));

export default ({mode}:{mode:string})=>{
  const dir=resolve(here,mode);
  const build={outDir:resolve(here,'dist',mode),emptyOutDir:true,minify:false as const,target:'es2020'};
  switch (mode) {
    case 'gmail':
      return {root:dir,define:{
        TASKCUP_GMAIL_ORIGIN:JSON.stringify(process.env.TASKCUP_GMAIL_ORIGIN),
        TASKCUP_GMAIL_CLIENT_ID:JSON.stringify(process.env.TASKCUP_GMAIL_CLIENT_ID),
      },build:{...build,lib:{entry:resolve(dir,'main.ts'),formats:['iife'],name:'TaskcupGmail',fileName:()=>'taskcup.js'}}};
    case 'outlook':
      return {root:dir,base:'./',define:{
        TASKCUP_OUTLOOK_ORIGIN:JSON.stringify(process.env.TASKCUP_OUTLOOK_ORIGIN),
        TASKCUP_OUTLOOK_CLIENT_ID:JSON.stringify(process.env.TASKCUP_OUTLOOK_CLIENT_ID),
      },build:{...build,rollupOptions:{input:{index:resolve(dir,'index.html'),dialog:resolve(dir,'dialog.html')}}}};
    case 'vscode': {
      return {root:dir,build:{...build,lib:{
        entry:resolve(dir,'extension.ts'),formats:['cjs'],fileName:()=>'extension.cjs',
      },rollupOptions:{external:['vscode']}}};
    }
    default:throw new Error('Unsupported client build target');
  }
};
