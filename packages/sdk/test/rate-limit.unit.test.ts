import {execFile} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {afterEach,expect,it,vi} from 'vitest';
import {executeOperation,type OperationDetails} from '../src/index';

const run = promisify(execFile);
const operation:OperationDetails = {
  method:'GET',template:'/profile',server:'/api',security:['bearerAuth'],credentialsOptional:false,binds:[],
};
const options = {baseUrl:'http://taskcup.test',token:'taskcup-sdk-fixture'};
const profile = {name:'Пример Читателя'};
function limited(retryAfter?:string) {
  return Response.json(
    {error:{code:'RATE_LIMITED',message:'Квота исчерпана'}},
    {status:429,headers:retryAfter===undefined ? {} : {'Retry-After':retryAfter}},
  );
}
afterEach(()=>vi.useRealTimers());

it('SDK waits for both Retry-After formats and reuses the same GET and credentials',async ()=>{
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-30T12:00:00Z'));
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(limited('2'))
    .mockResolvedValueOnce(limited('Mon, 30 Nov 2026 12:00:05 GMT'))
    .mockResolvedValueOnce(Response.json(profile));
  const result = executeOperation({...options,fetch},operation).catch(error=>error as unknown);
  await vi.advanceTimersByTimeAsync(1999);
  expect(fetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(fetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(2999);
  expect(fetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(await result).toMatchObject({status:200,data:profile});
  expect(fetch.mock.calls.map(([url,init])=>[
    url instanceof URL ? url.href : url,init?.method,new Headers(init?.headers).get('Authorization'),
  ])).toEqual(Array(3).fill(['http://taskcup.test/api/profile','GET','Bearer '+options.token]));
});

it('SDK returns the last 429 after two retries',async ()=>{
  vi.useFakeTimers();
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async ()=>limited('1'));
  const result = executeOperation({...options,fetch},operation).catch(error=>error as unknown);
  await vi.advanceTimersByTimeAsync(3000);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(await result).toMatchObject({status:429,code:'RATE_LIMITED'});
});

it.each([
  ['GET',undefined],['GET','11'],['GET','1.5'],['PATCH','1'],['POST','1'],['PUT','1'],['DELETE','1'],
] as const)('SDK sends %s with Retry-After %s once',async (method,retryAfter)=>{
  vi.useFakeTimers();
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async ()=>limited(retryAfter));
  const result = executeOperation({...options,fetch},{...operation,method},{body:method==='GET'
    ? undefined : {name:'Сверка накладных'}}).catch(error=>error as unknown);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(await result).toMatchObject({status:429,code:'RATE_LIMITED'});
});

it('SDK aborts a waiting retry without sending another request',async ()=>{
  vi.useFakeTimers();
  const controller = new AbortController();
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async ()=>limited('10'));
  const result = executeOperation({...options,fetch},operation,{signal:controller.signal}).catch(error=>error as unknown);
  await vi.advanceTimersByTimeAsync(1000);
  controller.abort();
  expect(await result).toMatchObject({name:'AbortError'});
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each(['/api/openapi.json','/api/profile'])('the Taskcup CLI recovers from a 429 on %s',async limitedPath=>{
  const paths:string[] = [];
  const schema = {openapi:'3.1.0',paths:{'/profile':{get:{responses:{
    '200':{content:{'application/json':{schema:{type:'object'}}}},
  }}}}};
  const server = createServer((request,response)=>{
    const path = request.url ?? '';
    const rateLimited = path===limitedPath && !paths.includes(path);
    paths.push(path);
    response.setHeader('Content-Type','application/json');
    if (rateLimited) {
      response.writeHead(429,{'Retry-After':'0'});
      response.end(JSON.stringify({error:{code:'RATE_LIMITED',message:'Квота исчерпана'}}));
    } else {
      response.end(JSON.stringify(path==='/api/openapi.json' ? schema : profile));
    }
  });
  try {
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const address = server.address();
    if (!address || typeof address==='string') throw Error('Missing loopback port');
    const script = fileURLToPath(new URL('../src/cli.ts',import.meta.url));
    const result = await run(process.execPath,['--import','tsx',script,'call','GET','/profile'],{
      env:{...process.env,TASKCUP_URL:'http://127.0.0.1:'+address.port},
      timeout:15000,
    });
    expect(JSON.parse(result.stdout)).toEqual(profile);
    expect(paths).toEqual(limitedPath==='/api/profile'
      ? ['/api/openapi.json','/api/profile','/api/profile']
      : ['/api/openapi.json','/api/openapi.json','/api/profile']);
  } finally {
    await new Promise<void>((resolve,reject)=>server.close(error=>error ? reject(error) : resolve()));
  }
},20000);
