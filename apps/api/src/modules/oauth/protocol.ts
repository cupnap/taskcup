import {Controller,Get,Header,HttpCode,Inject,Module,Post,Req,Res} from '@nestjs/common';
import type {Response} from 'express';
import {z} from 'zod';
import {urlCheck,idSchema} from '@taskcup/shared';
import {ApiError,Database,Public,ReadOnly,Require,type ActorRequest} from '../../core';
import {apiResource,mcpResource} from '../../core/oauth-resources';
import {ApiResponse,ApiSecurity,ApiRootServer} from '../../core/api-schema';
import {SecretsModule} from '../secrets';
import {Authorization} from './authorization';
import {ClientDocuments} from './client-documents';
import {ManagementModule} from './management';
import {mcpScopes} from './management-schemas';
import {Exchange} from './exchange';
import {identityClaims,OidcKeys} from './oidc';
import {issuer,oauthScopes} from './store';
import {OAuthRetention} from './retention';

const url=z.string().check(urlCheck);
const strings=z.array(z.string());
const metadataSchema=z.object({
  issuer:url,authorization_endpoint:url,token_endpoint:url,registration_endpoint:url,jwks_uri:url,userinfo_endpoint:url,
  introspection_endpoint:url,revocation_endpoint:url,response_types_supported:strings,code_challenge_methods_supported:strings,
  grant_types_supported:strings,subject_types_supported:strings,id_token_signing_alg_values_supported:strings,
  token_endpoint_auth_methods_supported:strings,introspection_endpoint_auth_methods_supported:strings,
  revocation_endpoint_auth_methods_supported:strings,scopes_supported:strings,claims_supported:strings,
  protected_resources:z.array(url),response_modes_supported:strings,authorization_response_iss_parameter_supported:z.literal(true),
  client_id_metadata_document_supported:z.boolean(),
});
const protectedMetadata=z.object({resource:url,authorization_servers:z.array(url),scopes_supported:strings,bearer_methods_supported:strings});
function describeResource(resource:string) {
  return {resource,authorization_servers:[issuer()],scopes_supported:oauthScopes,bearer_methods_supported:['header']};
}
const methods=['client_secret_basic','client_secret_post','none'];
@Public()
@ApiRootServer() @Controller('.well-known')
class Discovery {
  constructor(@Inject(ClientDocuments) private readonly documents:ClientDocuments) {}

  @Get('oauth-authorization-server') @ApiResponse(metadataSchema)
  oauth() {return this.metadata();}

  @Get('openid-configuration') @ApiResponse(metadataSchema)
  oidc() {return this.metadata();}

  @Get('oauth-protected-resource') @ApiResponse(protectedMetadata)
  site() {return describeResource(issuer());}

  @Get('oauth-protected-resource/api') @ApiResponse(protectedMetadata)
  api() {return describeResource(apiResource());}

  @Get('oauth-protected-resource/mcp') @ApiResponse(protectedMetadata)
  mcp() {return {...describeResource(mcpResource()),scopes_supported:mcpScopes};}

  private async metadata() {
    const base=issuer()+'/api/oauth/';
    return {issuer:issuer(),authorization_endpoint:base+'authorize',token_endpoint:base+'token',
      registration_endpoint:base+'register',jwks_uri:base+'jwks',userinfo_endpoint:base+'userinfo',
      introspection_endpoint:base+'introspect',revocation_endpoint:base+'revoke',
      response_types_supported:['code'],code_challenge_methods_supported:['S256'],
      grant_types_supported:['authorization_code','refresh_token','client_credentials'],
      subject_types_supported:['public'],id_token_signing_alg_values_supported:['RS256'],
      token_endpoint_auth_methods_supported:methods,introspection_endpoint_auth_methods_supported:methods.filter(m=>m!=='none'),
      revocation_endpoint_auth_methods_supported:methods,scopes_supported:oauthScopes,
      claims_supported:['iss','sub','aud','exp','iat','auth_time','nonce','name','email','email_verified'],
      protected_resources:[issuer(),apiResource(),mcpResource()],response_modes_supported:['query'],authorization_response_iss_parameter_supported:true,
      client_id_metadata_document_supported:await this.documents.supported()};
  }
}
const userinfo=z.object({sub:idSchema,email:z.string().optional(),name:z.string().optional(),email_verified:z.boolean().optional()});
@Controller('oauth')
class Resources {
  constructor(@Inject(Database) private readonly db:Database,@Inject(OidcKeys) private readonly keys:OidcKeys) {}

  @Public() @Get('jwks') @Header('Cache-Control','public, max-age=300') @ApiResponse(z.object({keys:z.array(z.object({kty:z.literal('RSA'),e:z.string(),n:z.string(),
    alg:z.literal('RS256'),use:z.literal('sig'),kid:z.string()}))}))
  jwks() {return this.keys.jwks();}

  @ApiSecurity({oauth2:['openid']}) @Require('oauth.resources') @Get('userinfo') @Header('Cache-Control','no-store') @ApiResponse(userinfo)
  async user(@Req() req:ActorRequest,@Res({passthrough:true}) res:Response) {
    if (!req.actor.token?.oauthClientId || !req.actor.token.oauthScopes?.includes('openid')) {
      res.set('WWW-Authenticate','Bearer error="insufficient_scope", scope="openid"');
      throw new ApiError(403,'FORBIDDEN','An OpenID access token is required');
    }
    const claims=await identityClaims(this.db.pool,req.actor.id,req.actor.token.oauthScopes);
    if (!claims) throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
    return claims;
  }

  @ApiSecurity({oauth2:['openid']}) @Require('oauth.resources') @ReadOnly() @Post('userinfo') @HttpCode(200) @Header('Cache-Control','no-store') @ApiResponse(userinfo)
  userPost(@Req() req:ActorRequest,@Res({passthrough:true}) res:Response) {return this.user(req,res);}

  @ApiSecurity({oauth2:[]}) @Require('oauth.resources') @Get('accessible-resources') @Header('Cache-Control','no-store')
  @ApiResponse(z.array(z.object({id:idSchema,url,name:z.string(),scopes:strings})))
  async resources(@Req() req:ActorRequest) {
    if (!req.actor.token?.oauthClientId) throw new ApiError(403,'FORBIDDEN','An OAuth access token is required');
    if (!req.actor.token.scopes.length) return [];
    const {rows:[site]}=await this.db.pool.query<{site_id:string}>('SELECT site_id FROM oauth_policy');
    return [{id:site!.site_id,url:issuer(),name:'Taskcup',scopes:req.actor.token.oauthScopes}];
  }
}

@Module({imports:[SecretsModule,ManagementModule],controllers:[Authorization,Discovery,Exchange,Resources],providers:[ClientDocuments,OidcKeys,OAuthRetention]})
export class ProtocolModule {}
