import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import type {TestContext} from 'node:test';
import {tokenHash} from '../../src/core';
import {issueFixture,response,type IssueTestUser} from '../issues-fixture';

export async function delegated(f: Awaited<ReturnType<typeof issueFixture>>, user: IssueTestUser, scopes: string[],
  origin = 'https://127.0.0.1') {
  const access = 'toa_' + randomBytes(32).toString('base64url');
  const {rows:[row]} = await f.db.pool.query<{grant_id:string;client_id:string}>(`WITH app AS (
    INSERT INTO oauth_clients(owner_id,name,redirect_uris,domains,scopes,auth_method) VALUES($1,'Служба проектов',$4,$3,$2,'none') RETURNING id
  ), consent AS (INSERT INTO oauth_grants(client_id,user_id,scopes) SELECT id,$1,$2 FROM app RETURNING id,client_id),
  family AS (INSERT INTO oauth_families(grant_id,scopes) SELECT id,$2 FROM consent RETURNING id),
  issued AS (INSERT INTO oauth_access_tokens(family_id,scopes,token_hash) SELECT id,$2,$5 FROM family)
  SELECT id AS grant_id,client_id FROM consent`,[user.id,scopes,[new URL(origin).hostname],[origin+'/callback'],tokenHash(access)]);
  return {...row!, request: (path: string, method = 'GET', body?: unknown) => fetch(f.base + path, {
    method, headers: {authorization: 'Bearer ' + access, ...(body instanceof FormData ? {} : {'content-type': 'application/json'})},
    body: body instanceof FormData || body === undefined ? body : JSON.stringify(body),
  })};
}

export async function oauthFixture(t:TestContext, machine=false, origin='https://app.example.test') {
  const f = await issueFixture(t);
  const id=randomUUID(), secret=randomBytes(32).toString('base64url');
  const verifier=randomBytes(32).toString('base64url');
  const redirect_uri=origin+'/вход?org=taskcup';
  const uri=new URL(redirect_uri).href;
  const scope=machine?'read':'openid profile email offline_access read manage:webhook';
  const account=machine?(await f.db.pool.query<{id:string}>(`INSERT INTO users(name,email,service_account)
    VALUES('Робот склада','robot@example.test',true) RETURNING id`)).rows[0]!.id:null;
  await f.db.pool.query(`INSERT INTO oauth_clients(id,owner_id,name,redirect_uris,domains,scopes,auth_method,secret_hash,service_account_id,distributed)
    VALUES($1,$2,'Клиент склада',$3,$7,$4,'client_secret_basic',$5,$6,true)`,
    [id,f.admin.id,[uri],scope.split(' '),tokenHash(secret),account,[new URL(origin).hostname]]);
  const params={response_type:'code',client_id:id,scope,redirect_uri:uri,state:'запрос-1',nonce:'проверка-1',code_challenge_method:'S256',
    code_challenge:createHash('sha256').update(verifier).digest('base64url')};
  const basic='Basic '+Buffer.from(id+':'+secret).toString('base64');
  const form=(path:string,body:Record<string,string>,auth=basic)=>fetch(f.base+'/oauth/'+path,{method:'POST',headers:{Authorization:auth},body:new URLSearchParams(body)});
  async function code() {
    const {review_token}=await response<{review_token:string}>(await f.request(f.member,'/oauth/consent?'+new URLSearchParams(params)),200);
    const result=await response<{url:string}>(await f.request(f.member,'/oauth/consent','POST',{...params,allow:true,review_token}),200);
    const url=new URL(result.url);
    assert.equal(url.searchParams.get('state'),params.state);
    assert.equal(url.searchParams.get('iss'),'http://taskcup.test');
    return url.searchParams.get('code')!;
  }
  const exchange=(token:string,overrides:Record<string,string>={})=>form('token',
    {grant_type:'authorization_code',code:token,redirect_uri:uri,code_verifier:verifier,...overrides});
  const introspect=(token:string)=>form('introspect',{token}).then(res=>response<{active:boolean;sub?:string;scope?:string}>(res,200));
  return {...f,params,basic,verifier,account,form,code,exchange,introspect,secret,clientId:id};
}
export type Tokens={access_token:string;refresh_token:string;id_token:string;expires_in:number;scope:string};
