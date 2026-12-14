import {createCipheriv,createDecipheriv,createHash,randomBytes,timingSafeEqual} from 'node:crypto';
import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import {scopes,taskcupOrigin} from '../../connector-tools/contract.ts';

// This relay bridges the generic Power Platform OAuth settings to Taskcup's S256 requirement.
// The relay never retains OAuth tokens. Taskcup still issues, scopes, refreshes and revokes them.
type Config={taskcup:string;origin:string;powerRedirect:string;clientId:string;clientSecret:string;key:Buffer};
type Stage='authorize'|'exchange';
type Token={expires:number;verifier:string;state?:string;code?:string};
const stateLifetime=10*60_000;
const codeLifetime=90_000;

function same(left:string,right:string) {
  return timingSafeEqual(createHash('sha256').update(left).digest(),createHash('sha256').update(right).digest());
}

function encrypt(stage:Stage,data:Token,key:Buffer) {
  const nonce=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',key,nonce);
  cipher.setAAD(Buffer.from(stage));
  const contents=Buffer.concat([cipher.update(JSON.stringify(data),'utf8'),cipher.final()]);
  return Buffer.concat([nonce,cipher.getAuthTag(),contents]).toString('base64url');
}

function decrypt(stage:Stage,token:string|null,key:Buffer) {
  if (!token || !/^[a-zA-Z0-9_-]{38,4400}$/.test(token)) return;
  try {
    const bytes=Buffer.from(token,'base64url');
    const cipher=createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));
    cipher.setAAD(Buffer.from(stage));
    cipher.setAuthTag(bytes.subarray(12,28));
    const data=JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)),cipher.final()]).toString()) as Token;
    if (Number.isSafeInteger(data.expires) && data.expires>=Date.now() && /^[a-zA-Z0-9_-]{43}$/.test(data.verifier)) return data;
  } catch { return; }
}

function finish(res:ServerResponse,status:number,data:object) {
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'}).end(JSON.stringify(data));
}

function redirect(res:ServerResponse,address:URL,params:URLSearchParams) {
  const url=new URL(address);
  for (const [name,value] of params) url.searchParams.set(name,value);
  res.writeHead(303,{Location:url.href}).end();
}

async function form(req:IncomingMessage) {
  if (!/^application\/x-www-form-urlencoded(?:;|$)/i.test(req.headers['content-type']??'')) return;
  const chunks:Buffer[]=[];
  let length=0;
  for await (const chunk of req) {
    length+=chunk.length;
    if (length>16_384) return;
    chunks.push(chunk);
  }
  const values=new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  if (new Set(values.keys()).size!==Array.from(values.keys()).length) return;
  return values;
}

function authenticate(header:string|undefined,values:URLSearchParams,config:Config) {
  if (!header) return values.get('client_id')===config.clientId && same(values.get('client_secret')??'',config.clientSecret);
  if (values.has('client_secret') || values.has('client_id')) return false;
  const encoded=/^Basic ([a-z0-9+/]+={0,2})$/i.exec(header)?.[1];
  if (!encoded) return false;
  try {
    const pair=Buffer.from(encoded,'base64').toString('utf8');
    const split=pair.indexOf(':');
    return split>0 && decodeURIComponent(pair.slice(0,split))===config.clientId &&
      same(decodeURIComponent(pair.slice(split+1)),config.clientSecret);
  } catch { return false; }
}

export function oauthBroker(config:Config, request=fetch) {
  const taskcup=taskcupOrigin(config.taskcup);
  const origin=taskcupOrigin(config.origin);
  const callback=new URL(config.powerRedirect);
  if (callback.protocol!=='https:' || callback.username || callback.password || callback.hash || config.key.length!==32 ||
      !config.clientId || !config.clientSecret) throw Error('Invalid Power Platform OAuth relay configuration');
  const relayCallback=origin+'/callback';
  const requestedScope=scopes.join(' ');
  return createServer(async (req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    const invalid=()=>finish(res,400,{error:'invalid_request'});
    try {
      const route=new URL(req.url??'/',origin);
      if (route.origin!==origin || route.hash) return invalid();
      const params=route.searchParams;
      if (new Set(params.keys()).size!==Array.from(params.keys()).length) return invalid();
      if (req.method==='GET' && route.pathname==='/authorize') {
        const state=params.get('state');
        if (params.get('client_id')!==config.clientId || params.get('redirect_uri')!==callback.href || params.get('response_type')!=='code' ||
            !state || state.length>750) return invalid();
        const verifier=randomBytes(32).toString('base64url');
        const challenge=createHash('sha256').update(verifier).digest('base64url');
        const sealed=encrypt('authorize',{state,verifier,expires:Date.now()+stateLifetime},config.key);
        return redirect(res,new URL('/api/oauth/authorize',taskcup),new URLSearchParams({client_id:config.clientId,
          redirect_uri:relayCallback,response_type:'code',scope:requestedScope,state:sealed,code_challenge:challenge,code_challenge_method:'S256',
        }));
      }
      if (req.method==='GET' && route.pathname==='/callback') {
        const data=decrypt('authorize',params.get('state'),config.key);
        if (!data?.state || params.get('iss')!==taskcup) return invalid();
        const code=params.get('code');
        if (!code || !/^toc_[a-zA-Z0-9_-]{43}$/.test(code))
          return redirect(res,callback,new URLSearchParams({state:data.state,error:'access_denied'}));
        const packed=encrypt('exchange',{code,verifier:data.verifier,expires:Date.now()+codeLifetime},config.key);
        return redirect(res,callback,new URLSearchParams({state:data.state,code:packed}));
      }
      if (req.method!=='POST' || route.pathname!=='/token') return finish(res,404,{error:'not_found'});
      const input=await form(req);
      if (!input) return invalid();
      if (!authenticate(req.headers.authorization,input,config)) return finish(res,401,{error:'invalid_client'});
      const grant=input.get('grant_type');
      const exchange=new URLSearchParams({client_id:config.clientId,client_secret:config.clientSecret});
      if (grant==='authorization_code') {
        if (input.get('redirect_uri')!==callback.href) return invalid();
        const data=decrypt('exchange',input.get('code'),config.key);
        if (!data?.code) return finish(res,400,{error:'invalid_grant'});
        exchange.set('code',data.code);
        exchange.set('code_verifier',data.verifier);
        exchange.set('redirect_uri',relayCallback);
      } else if (grant==='refresh_token') {
        const token=input.get('refresh_token');
        if (!token || !/^tor_[a-zA-Z0-9_-]{43}$/.test(token)) return invalid();
        exchange.set('refresh_token',token);
      } else return finish(res,400,{error:'unsupported_grant_type'});
      exchange.set('grant_type',grant);
      const result=await request(taskcup+'/api/oauth/token',{method:'POST',body:exchange,redirect:'error',signal:AbortSignal.timeout(10000)});
      const body=await result.json() as Record<string,unknown>;
      if (!result.ok) return result.status>=500?finish(res,503,{error:'temporarily_unavailable'}):finish(res,400,{error:'invalid_grant'});
      if (typeof body.access_token!=='string' || typeof body.expires_in!=='number') return finish(res,502,{error:'server_error'});
      return finish(res,200,{access_token:body.access_token,refresh_token:body.refresh_token,expires_in:body.expires_in,token_type:'Bearer',scope:body.scope});
    } catch {
      return finish(res,503,{error:'temporarily_unavailable'});
    }
  });
}
