import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {build,type Plugin} from 'vite';
import {pwaLanguagePacks} from './pwa-language-packs';

const path = (relative:string) => fileURLToPath(new URL(relative,import.meta.url));
const contentTypes:Record<string,string> = {
  'offline.js':'text/javascript; charset=utf-8',
  'service-worker.js':'text/javascript; charset=utf-8',
  'offline.css':'text/css; charset=utf-8',
};
const staticShell = ['offline.html','manifest.webmanifest','pwa/192.png','pwa/512.png'];
const bundlePath = 'pwa/build';
const workerName = 'service-worker.js';

async function compileShell() {
  // The classic worker must be standalone even when it shares code with the page.
  const [shell,workerBuild] = await Promise.all(['offline','service-worker'].map(name=>build({
    configFile:false, publicDir:false, logLevel:'silent', root:path('./'), esbuild:{jsx:'automatic'},
    plugins:[pwaLanguagePacks()],
    build:{
      write:false,emptyOutDir:false,cssCodeSplit:false,modulePreload:false,assetsDir:bundlePath,
      commonjsOptions:{include:[/packages\/shared\/dist/,/node_modules/]},
      rollupOptions:{
        input:{[name]:path('./src/pwa/'+name+'.ts')},
        output:{entryFileNames:'[name].js',assetFileNames:'offline.[ext]',chunkFileNames:bundlePath+'/[name]-[hash].js',
          ...(name==='service-worker' && {inlineDynamicImports:true,format:'iife' as const})},
      },
    },
  })));
  const assets = new Map<string,string|Uint8Array>();
  for (const result of [shell,workerBuild]) {
    if (!result || Array.isArray(result) || !('output' in result)) throw Error('Missing offline build output');
    for (const item of result.output) assets.set(item.fileName,item.type==='chunk' ? item.code : item.source);
  }
  const digest = createHash('sha256');
  for (const [filename,source] of assets) digest.update(filename).update(source);
  for (const file of await Promise.all(staticShell.map(name=>readFile(path('./public/'+name))))) digest.update(file);
  const worker = assets.get(workerName);
  if (typeof worker!=='string' || !worker.includes('__TASKCUP_OFFLINE_VERSION__') || !worker.includes('__TASKCUP_OFFLINE_ASSETS__') ||
      !assets.has('offline.css') || !assets.has('offline.js')) throw Error('Incomplete offline shell');
  const additional = [...assets.keys()].filter(name=>name.startsWith(bundlePath+'/'));
  assets.set(workerName,worker.replace('__TASKCUP_OFFLINE_VERSION__',digest.digest('hex').slice(0,20))
    .replace('__TASKCUP_OFFLINE_ASSETS__',additional.map(name=>'/'+name).join(',')));
  return assets;
}

export function pwaAssets():Plugin {
  let compiled:ReturnType<typeof compileShell> | undefined;
  function assets() {
    compiled ??= compileShell().catch((error:unknown) => {
      compiled = undefined;
      throw error;
    });
    return compiled;
  }
  return {
    name:'taskcup-pwa-assets',
    configureServer(server) {
      server.watcher.on('all',(_event,filename)=>{
        if (filename.includes('/src/') || staticShell.some(asset=>filename.endsWith('/public/'+asset))) compiled=undefined;
      });
      server.middlewares.use((req,res,next)=>{
        const name = req.url?.split('?')[0]?.slice(1) ?? '';
        const contentType = contentTypes[name] ?? (name.startsWith(bundlePath+'/') && name.endsWith('.js') ? contentTypes['offline.js'] : undefined);
        if (!contentType) return next();
        void assets().then(output=>{
          if (!output.has(name)) return next();
          res.setHeader('Content-Type',contentType);
          res.setHeader('Cache-Control','no-cache');
          res.end(req.method==='HEAD' ? undefined : output.get(name));
        }).catch(next);
      });
    },
    async generateBundle() {
      for (const [fileName,source] of await assets()) this.emitFile({type:'asset',fileName,source});
    },
  };
}
