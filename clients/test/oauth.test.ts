import assert from 'node:assert/strict';
import test from 'node:test';
import {acceptToken,authorize,exchange,oauthCode,refresh} from '../shared/oauth.ts';
import {ClientError,webTransport} from '../shared/taskcup.ts';

const origin='https://taskcup.example.test';
const clientId='00000000-0000-4000-8000-000000000001';
const redirectUri='https://mail.example.test/dialog.html';
const config={origin,clientId,redirectUri,refresh:false};
const clientCode='toc_'+'x'.repeat(43);
const access='toa_'+'y'.repeat(43);
const refreshToken='tor_'+'z'.repeat(43);

test('Gmail and Outlook bind PKCE credentials to the expected issuer, state and public client',()=>{
  const state='r'.repeat(43),verifier='v'.repeat(43),challenge='c'.repeat(43);
  const link=new URL(authorize(config,state,challenge));
  assert.equal(link.origin,origin);
  assert.equal(link.pathname,'/api/oauth/authorize');
  for (const [key,value] of Object.entries({
    client_id:clientId,state,redirect_uri:redirectUri,scope:'read write',code_challenge_method:'S256',
    code_challenge:challenge,resource:origin+'/api',
  })) assert.equal(link.searchParams.get(key),value);
  for (const query of [
    {code:clientCode,iss:'https://other.example.test',state},
    {code:clientCode,iss:origin,state:'other'},
    {code:clientCode,iss:origin,state,error:'access_denied'},
  ]) assert.throws(()=>oauthCode(query,origin,state),ClientError);
  assert.deepEqual(exchange(config,oauthCode({code:clientCode,iss:origin,state},origin,state),verifier).form,{
    grant_type:'authorization_code',client_id:clientId,redirect_uri:redirectUri,code:clientCode,code_verifier:verifier,
  });
});

test('Outlook keeps a short-lived access grant, Gmail requires a rotatable offline grant',()=>{
  const data={access_token:access,token_type:'Bearer',expires_in:3600,scope:'read write'};
  assert.deepEqual(acceptToken(data,false,100),{access,expiresAt:3_600_100});
  assert.throws(()=>acceptToken({...data,refresh_token:refreshToken},false),ClientError);
  assert.throws(()=>acceptToken({...data,scope:'read write project:admin'},false),ClientError);
  assert.throws(()=>acceptToken(data,true),ClientError);
  assert.deepEqual(acceptToken({...data,scope:'read write offline_access',refresh_token:refreshToken},true,100),
    {access,refresh:refreshToken,expiresAt:3_600_100});
  assert.deepEqual(refresh({...config,refresh:true},refreshToken).form,
    {grant_type:'refresh_token',client_id:clientId,refresh_token:refreshToken});
});

test('browser transport drops cookies and never follows a redirect with a grant',async()=>{
  let attempted:{url:Parameters<typeof fetch>[0];init:RequestInit|undefined}|undefined;
  const network:typeof fetch=async (url,init)=>{
    attempted={url,init};
    throw new Error('failed to fetch');
  };
  const send=webTransport(origin,network);
  await assert.rejects(send({method:'GET',path:'/api/issues/SHIP-12'},access),{status:503});
  assert.equal(attempted?.url,origin+'/api/issues/SHIP-12');
  assert.equal(attempted?.init?.redirect,'error');
  assert.equal(attempted?.init?.credentials,'omit');
  assert.equal(new Headers(attempted?.init?.headers).get('authorization'),'Bearer '+access);
  await assert.rejects(send({method:'GET',path:'//untrusted.test'},access),{status:400});
});
