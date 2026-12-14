import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {copyFile,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve,join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {issueFixture,response} from './issues-fixture';

const run = promisify(execFile);
const packageRoot = resolve(__dirname,'../../../packages/sdk');
const tsc = resolve(__dirname,'../../../node_modules/typescript/bin/tsc');

test('the Taskcup CLI discovers and calls API endpoints and generates a compilable typed SDK', async t => {
  const directory = await mkdtemp(join(tmpdir(),'taskcup-sdk-'));
  const previousStorage = process.env.ATTACHMENTS_DIR;
  process.env.ATTACHMENTS_DIR = join(directory,'attachments');
  t.after(async ()=>{
    if (previousStorage===undefined) delete process.env.ATTACHMENTS_DIR;
    else process.env.ATTACHMENTS_DIR = previousStorage;
    await rm(directory,{force:true,recursive:true});
  });
  const f = await issueFixture(t);
  const {secret} = await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
    name:'Клиент для чтения интеграций',scopes:['read'],
  }),201);
  const writable = await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
    name:'Клиент для загрузки вложений',scopes:['write'],
  }),201);
  const installation = join(directory,'node_modules/@taskcup/sdk');
  await mkdir(installation,{recursive:true});
  await copyFile(join(packageRoot,'package.json'),join(installation,'package.json'));
  await writeFile(join(directory,'package.json'),'{"type":"module"}');
  await run(process.execPath,[tsc,'-p',join(packageRoot,'tsconfig.json'),'--outDir',join(installation,'dist')],{timeout:25000});
  const executable = join(installation,'dist/cli.js');
  const origin = new URL(f.base).origin;
  const runCli = (token:string,...args:string[])=>run(process.execPath,[executable,...args],{
    env:{...process.env,TASKCUP_URL:origin,TASKCUP_TOKEN:token},timeout:25000,maxBuffer:4*1024*1024,
  });
  const cli = (...args:string[])=>runCli(secret,...args);
  const help = await cli('--help');
  assert.match(help.stdout,/taskcup generate/);
  assert.match(help.stdout,/taskcup call/);
  assert.match((await cli('list')).stdout,/GET \/profile\b/);
  assert.deepEqual(JSON.parse((await cli('call','GET','/profile')).stdout).id,f.member.id);
  await assert.rejects(runCli(secret+'\ninvalid','call','GET','/profile'),{
    stderr:'Invalid Taskcup request header\n',
  });
  await assert.rejects(cli('call','PATCH','/profile','--body','{"name":"Недопустимо"}'),{
    stderr:'Taskcup API returned 403 (FORBIDDEN)\n',
  });
  await assert.rejects(cli('call','GET','/issues/{issueKey}'),{
    stderr:'Missing required path parameter issueKey\n',
  });
  const issue = await response<{key:string}>(await f.request(f.member,f.list,'POST',{title:'Принять акт от подрядчика'}),201);
  const filenameOnDisk = join(directory,'Акт приёмки.txt');
  const attachmentText = 'Поставка № 27 принята';
  await writeFile(filenameOnDisk,attachmentText);
  const {stdout:created} = await runCli(writable.secret,'call','POST','/issues/{issueKey}/attachments',
    '--path','issueKey='+issue.key,'--file','file='+filenameOnDisk);
  const attachment = JSON.parse(created) as {id:string;name:string};
  assert.equal(attachment.name,'Акт приёмки.txt');
  assert.equal((await cli('call','GET','/issues/{issueKey}/attachments/{attachmentId}',
    '--path','issueKey='+issue.key,'--path','attachmentId='+attachment.id)).stdout,attachmentText);

  const filename = join(directory,'generated.ts');
  await cli('generate','--output',filename);
  const generated = await readFile(filename,'utf8');
  assert.match(generated,/"GET \/profile":/);
  assert.match(generated,/"issueKey": string/);
  const caller = join(directory,'caller.ts');
  await writeFile(caller,`import { createTaskcup } from './generated.js';
    const client = createTaskcup({baseUrl:process.env.TASKCUP_URL!,token:process.env.TASKCUP_TOKEN!});
    async function main() {
      const {data} = await client.request('GET /profile');
      const id: string = data.id;
      process.stdout.write(id);
    }
    if (false) {
      // @ts-expect-error Issue path parameters are required.
      void client.request('GET /issues/{issueKey}');
      // @ts-expect-error The generated request body checks token scopes.
      void client.request('POST /profile/tokens',{body:{name:'Недопустимо',scopes:['owner']}});
    }
    void main();
  `);
  await run(process.execPath,[tsc,
    '--noEmit','--strict','--skipLibCheck','--target','ES2022','--module','NodeNext',
    '--typeRoots',resolve(__dirname,'../../../node_modules/@types'),'--types','node',caller],
  {timeout:25000,maxBuffer:2*1024*1024}).catch((error:unknown)=>{
    const failure = error as {stdout?:string};
    throw new Error(failure.stdout || 'Generated SDK did not typecheck',{cause:error});
  });
  const result = await run(process.execPath,['--import','tsx',caller],{
    env:{...process.env,TASKCUP_URL:origin,TASKCUP_TOKEN:secret},timeout:10000,
  });
  assert.equal(result.stdout,f.member.id);
});
