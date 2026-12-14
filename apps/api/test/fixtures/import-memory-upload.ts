import {openAsBlob,readFileSync} from 'node:fs';

async function upload() {
  const {path,url,cookie,format} = JSON.parse(readFileSync(0,'utf8')) as Record<'path'|'url'|'cookie'|'format',string>;
  const form = new FormData();
  form.set('file',await openAsBlob(path),'export.json');
  form.set('config',JSON.stringify({format,mode:'preview'}));
  const result = await fetch(url,{method:'POST',headers:{cookie,origin:'http://taskcup.test','x-taskcup-request':'1'},body:form});
  process.stdout.write(JSON.stringify({status:result.status,body:await result.text()}));
}
void upload().catch(() => { process.exitCode = 1; });
