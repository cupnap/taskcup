import {ClientError,encoded,isId,type ClientRequest} from './taskcup.ts';

export type OAuthConfig={origin:string;clientId:string;redirectUri:string;refresh:boolean};
export type OAuthToken={access:string;refresh?:string;expiresAt:number};

export function authorize(config:OAuthConfig,state:string,challenge:string) {
  if (!isId(config.clientId)) throw new ClientError(400);
  return config.origin+'/api/oauth/authorize?'+encoded({
    response_type:'code',client_id:config.clientId,redirect_uri:config.redirectUri,
    scope:config.refresh?'read write offline_access':'read write',resource:config.origin+'/api',
    state,code_challenge_method:'S256',code_challenge:challenge,
  });
}

export function oauthCode(input:Record<string,string|undefined>,issuer:string,state:string) {
  if (!input.code || !/^toc_[A-Za-z0-9_-]{43}$/.test(input.code) || input.iss!==issuer || input.state!==state || input.error)
    throw new ClientError(401);
  return input.code;
}

export function exchange(config:OAuthConfig,code:string,verifier:string):ClientRequest {
  return {method:'POST',path:'/api/oauth/token',form:{
    grant_type:'authorization_code',client_id:config.clientId,redirect_uri:config.redirectUri,
    code,code_verifier:verifier,
  }};
}

export function refresh(config:OAuthConfig,token:string):ClientRequest {
  return {method:'POST',path:'/api/oauth/token',form:{
    grant_type:'refresh_token',client_id:config.clientId,refresh_token:token,
  }};
}

export function revoke(config:OAuthConfig,token:string):ClientRequest {
  return {method:'POST',path:'/api/oauth/revoke',form:{client_id:config.clientId,token}};
}

export function acceptToken(data:unknown,expectedRefresh:boolean,now=Date.now()):OAuthToken {
  if (!data || typeof data!=='object') throw new ClientError(502);
  const token=data as Record<string,unknown>;
  const access=token.access_token;
  const refreshToken=token.refresh_token;
  const seconds=token.expires_in;
  if (typeof access!=='string' || !/^toa_[A-Za-z0-9_-]{43}$/.test(access) ||
    token.token_type!=='Bearer' || typeof seconds!=='number' || !Number.isInteger(seconds) || seconds<1 || seconds>86_400 ||
    (expectedRefresh ? typeof refreshToken!=='string' || !/^tor_[A-Za-z0-9_-]{43}$/.test(refreshToken) : refreshToken!==undefined) ||
    typeof token.scope!=='string') throw new ClientError(502);
  const scopes=new Set(token.scope.split(' '));
  if (!scopes.has('read') || !scopes.has('write') || scopes.size!==(expectedRefresh?3:2) ||
      expectedRefresh && !scopes.has('offline_access')) throw new ClientError(502);
  return {access,expiresAt:now+seconds*1000,...typeof refreshToken==='string'&&{refresh:refreshToken}};
}
