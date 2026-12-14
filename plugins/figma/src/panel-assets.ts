import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import type {Asset} from './http.ts';

export function panelAssets(origin:string) {
  const manifest=JSON.parse(readFileSync(new URL('../taskcup/manifest.json',import.meta.url),'utf8')) as object;
  // The public shell runs in an opaque sandbox. Its data requests require a signed Taskcup ticket.
  const panelCsp="default-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts allow-forms allow-popups;"
    +`script-src ${origin}; style-src ${origin}; connect-src ${origin}; frame-src https://embed.figma.com;`;
  const assets=new Map<string,Asset>([
    ['/manifest.json',{content:JSON.stringify({...manifest,baseUrl:origin}),type:'application/json',csp:"default-src 'none'"}],
  ]);
  for (const [path,file,type] of [
    ['/issue.html','../web/issue.html','text/html; charset=utf-8'],
    ['/issue.css','../web/issue.css','text/css; charset=utf-8'],
    ['/issue.js','../web/issue.ts','text/javascript; charset=utf-8'],
    ['/copy.js','./copy.ts','text/javascript; charset=utf-8'],
    ['/locale-tags.js','../../../packages/shared/src/modules/localization/locale-tags.ts','text/javascript; charset=utf-8'],
    ['/design.js','./design.ts','text/javascript; charset=utf-8'],
  ] as const) {
    const source=readFileSync(new URL(file,import.meta.url),'utf8');
    const content=file.endsWith('.ts')?stripTypeScriptTypes(source)
      .replace(/'\.\.\/src\/(copy|design)\.ts'/g, "'./$1.js'")
      .replace("'../../../packages/shared/src/modules/localization/locale-tags.ts'", "'./locale-tags.js'"):source;
    assets.set(path,{content,type,csp:panelCsp});
  }
  return assets;
}
