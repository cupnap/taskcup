#!/usr/bin/env node
import {readFile,writeFile} from 'node:fs/promises';
import {openAsBlob} from 'node:fs';
import {basename} from 'node:path';
import {parseArgs} from 'node:util';
import {executeOperation,taskcupOrigin,TaskcupHttpError,type ClientOptions,type OperationDetails} from './index.js';
import {generateTaskcupSdk,operationCatalog} from './generator.js';
import {fetchWithRateLimitRetry} from './retry.js';

const help = `Taskcup CLI

  taskcup list [path-prefix]
  taskcup call METHOD PATH [--path NAME=VALUE] [--query NAME=VALUE] [--header NAME=VALUE]
                           [--body JSON | --body-file FILE] [--file FIELD=PATH] [--accept MIME]
  taskcup generate [--openapi FILE] [--output FILE]

Set TASKCUP_URL to the HTTP(S) origin, such as http://localhost:5173. Set TASKCUP_TOKEN
for bearer authentication. TASKCUP_JIRA_USERNAME selects Jira Basic authentication
when available. TASKCUP_OAUTH_ACCESS_TOKEN and TASKCUP_SESSION_TOKEN are accepted
when an operation uses those credentials. For OAuth client authentication, use
TASKCUP_OAUTH_CLIENT_ID and TASKCUP_OAUTH_CLIENT_SECRET. --openapi reads a local
specification. Generate writes TypeScript to stdout unless --output is supplied.

Examples
  taskcup call GET /profile
  taskcup call GET '/issues/{issueKey}' --path issueKey=SHIP-1
  taskcup call GET /query/search --query 'q=project = SHIP'
  taskcup generate --output taskcup.generated.ts
`;

function argumentsFor(args:string[]) {
  try {
    return parseArgs({
      args,allowPositionals:true,strict:true,
      options:{
        help:{type:'boolean',short:'h'},
        openapi:{type:'string'},
        output:{type:'string'},
        path:{type:'string',multiple:true},
        query:{type:'string',multiple:true},
        header:{type:'string',multiple:true},
        body:{type:'string'},
        'body-file':{type:'string'},
        file:{type:'string',multiple:true},
        accept:{type:'string'},
      },
    });
  } catch {
    throw Error('Invalid arguments. Run taskcup --help.');
  }
}

async function loadDocument(origin:string|undefined, path?:string):Promise<unknown> {
  if (path) {
    const contents = await readFile(path,'utf8');
    try {
      return JSON.parse(contents);
    } catch {
      throw Error('OpenAPI specification must contain valid JSON');
    }
  }
  if (!origin) throw Error('Set TASKCUP_URL or use --openapi FILE');
  const response = await fetchWithRateLimitRetry(fetch,origin+'/api/openapi.json',{
    redirect:'error',signal:AbortSignal.timeout(15000),headers:{Accept:'application/json'},
  });
  if (!response.ok) throw new TaskcupHttpError(response.status,response.headers);
  return response.json().catch(()=>{
    throw Error('OpenAPI specification must contain valid JSON');
  });
}

function credentials(baseUrl:string,env:NodeJS.ProcessEnv):ClientOptions {
  const id = env.TASKCUP_OAUTH_CLIENT_ID;
  const secret = env.TASKCUP_OAUTH_CLIENT_SECRET;
  return {
    baseUrl,token:env.TASKCUP_TOKEN,jiraUsername:env.TASKCUP_JIRA_USERNAME,oauthAccessToken:env.TASKCUP_OAUTH_ACCESS_TOKEN,
    sessionToken:env.TASKCUP_SESSION_TOKEN,oauthClient:id && secret ? {id,secret} : undefined,
  };
}

function bindings(operation:OperationDetails, location:'query'|'path'|'header', args:string[] = []) {
  const pairs = new Map<string,string[]>();
  for (const argument of args) {
    const at = argument.indexOf('=');
    if (at<1) throw Error('Expected NAME=VALUE for --'+location);
    const key = argument.slice(0,at);
    const parameter = operation.binds.find(item=>item.location===location &&
      (location==='header' ? item.name.toLowerCase()===key.toLowerCase() : item.name===key));
    if (!parameter) throw Error('Operation has no matching '+location+' parameter');
    const values = pairs.get(parameter.name) ?? [];
    if (location!=='query' && values.length) throw Error('Duplicate '+location+' parameter');
    values.push(argument.slice(at+1));
    pairs.set(parameter.name,values);
  }
  return Object.fromEntries([...pairs].map(([key,values])=>[key,values.length===1 ? values[0] : values]));
}

async function requestBody(data?:string, file?:string):Promise<unknown> {
  if (data!==undefined && file!==undefined) throw Error('Choose --body or --body-file');
  if (file!==undefined) data = await readFile(file,'utf8');
  if (data===undefined) return;
  try {
    return JSON.parse(data);
  } catch {
    throw Error('Request body must be valid JSON');
  }
}

async function uploadBody(operation:OperationDetails, body:unknown, files:string[] = []):Promise<unknown> {
  if (!files.length) return body;
  const accepted = operation.body?.files;
  if (!accepted?.length) throw Error('This operation does not accept file uploads');
  if (body!==undefined && (!body || typeof body!=='object' || Array.isArray(body)))
    throw Error('A multipart body requires named fields');
  const upload = new FormData();
  for (const [key,value] of Object.entries(body ?? {})) {
    if (typeof value!=='string' && typeof value!=='number' && typeof value!=='boolean')
      throw Error('Multipart text fields require scalar values');
    if (accepted.includes(key)) throw Error('Provide file fields with --file');
    upload.append(key,String(value));
  }
  for (const argument of files) {
    const equals = argument.indexOf('=');
    if (equals<1 || equals===argument.length-1) throw Error('Expected FIELD=PATH for --file');
    const key = argument.slice(0,equals);
    const path = argument.slice(equals+1);
    if (!accepted.includes(key)) throw Error('Operation has no matching file field');
    upload.append(key,await openAsBlob(path),basename(path));
  }
  return upload;
}

async function main(args:string[],env:NodeJS.ProcessEnv) {
  const {positionals:[command,...rest],values} = argumentsFor(args);
  if (!command || values.help || command==='help') {
    process.stdout.write(help);
    return;
  }
  if (!['list','call','generate'].includes(command)) throw Error('Unknown command. Run taskcup --help.');
  const origin = env.TASKCUP_URL ? taskcupOrigin(env.TASKCUP_URL) : undefined;
  const document = await loadDocument(origin,values.openapi);
  if (command==='generate') {
    if (rest.length || values.path || values.query || values.header || values.body!==undefined || values['body-file'] || values.file || values.accept)
      throw Error('Use taskcup generate [--openapi FILE] [--output FILE]');
    const generated = generateTaskcupSdk(document);
    if (values.output) await writeFile(values.output,generated,{flag:'wx'});
    else process.stdout.write(generated);
    return;
  }
  const catalog = operationCatalog(document);
  if (command==='list') {
    if (rest.length>1 || values.output || values.path || values.query || values.header || values.body!==undefined || values['body-file'] || values.file || values.accept)
      throw Error('Use taskcup list [path-prefix]');
    for (const [key,operation] of catalog)
      if (!rest[0] || operation.template.startsWith(rest[0])) process.stdout.write(key+'\n');
    return;
  }
  if (!origin) throw Error('Set TASKCUP_URL to call the API');
  if (rest.length!==2 || values.output) throw Error('Use taskcup call METHOD PATH [options]');
  const operation = catalog.get(rest[0]!.toUpperCase()+' '+rest[1]);
  if (!operation) throw Error('Unknown operation. Run taskcup list.');
  const {data} = await executeOperation(credentials(origin,env),operation,{
    path:bindings(operation,'path',values.path),
    query:bindings(operation,'query',values.query),
    headers:bindings(operation,'header',values.header),
    body:await uploadBody(operation,await requestBody(values.body,values['body-file']),values.file),
    accept:values.accept,
  });
  if (data instanceof ArrayBuffer) process.stdout.write(Buffer.from(data));
  else if (typeof data==='string') process.stdout.write(data);
  else if (data!==undefined) process.stdout.write(JSON.stringify(data,null,2)+'\n');
}

main(process.argv.slice(2),process.env).catch((error:unknown)=>{
  const message = error instanceof Error ? error.message : 'Taskcup command failed';
  process.stderr.write(message+'\n');
  process.exitCode=1;
});
