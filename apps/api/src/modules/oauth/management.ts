import {Controller,Delete,Get,Header,HttpCode,Inject,Module,Patch,Post,Put,Req,Res} from '@nestjs/common';
import type {Request,Response} from 'express';
import {z} from 'zod';
import {errorSchema,idSchema,pageResultSchema,searchPageSchema} from '@taskcup/shared';
import {AllowAnonymousRegistration,ApiError,parse,Require,SessionOnly,UnscopedParams,type ActorRequest} from '../../core';
import {ApiSecurity,ApiAdditionalResponse,ApiBody,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {clientAddress} from '../../core/client-address';
import {clientFamily} from '../../core/audit';
import {OAuthManagement} from './management-store';
import {adminPatch,anonymousClient,defaultClientScopes,identityScopes,anonymousRegisterInput,appOutput,createClient,grantOutput,issuedApp,patchClient,policy,registeredOutput,registerInput,registrationError,revokeClientAccess,unverifiedScopes} from './management-schemas';

@Controller('oauth/clients')
@Require('oauth.self')
@SessionOnly()
class DeveloperClients {
  constructor(@Inject(OAuthManagement) private readonly service:OAuthManagement) {}

  @Get() @ApiResponse(pageResultSchema(appOutput))
  list(@Req() req:ActorRequest,@ApiQuery(searchPageSchema) page:unknown) {
    return this.service.clients(page,req.actor.id);
  }

  @Post() @ApiResponse(issuedApp) @Header('Cache-Control','no-store')
  create(@Req() req:ActorRequest,@ApiBody(createClient) body:unknown) {
    return this.service.create(req.actor,body);
  }

  @Patch(':id') @UnscopedParams('id') @ApiResponse(appOutput)
  update(@Req() req:ActorRequest,@ApiParam('id',idSchema) id:string,@ApiBody(patchClient) body:unknown) {
    return this.service.update(req.actor,parse(idSchema,id),body);
  }

  @Post(':id/rotate') @UnscopedParams('id') @ApiResponse(issuedApp) @Header('Cache-Control','no-store')
  rotate(@Req() req:ActorRequest,@ApiParam('id',idSchema) id:string,@ApiBody(z.object({}).strict().optional()) body:unknown) {
    parse(z.object({}).strict().optional(),body);
    return this.service.rotate(req.actor,parse(idSchema,id));
  }

  @Delete(':id') @UnscopedParams('id') @HttpCode(204)
  remove(@Req() req:ActorRequest,@ApiParam('id',idSchema) id:string) {
    return this.service.remove(req.actor,parse(idSchema,id));
  }
}

@Controller('profile/oauth/grants')
@Require('oauth.self')
@SessionOnly()
class ConnectedApps {
  constructor(@Inject(OAuthManagement) private readonly service:OAuthManagement) {}

  @Get() @ApiResponse(pageResultSchema(grantOutput))
  list(@Req() req:ActorRequest,@ApiQuery(searchPageSchema) page:unknown) {
    return this.service.grants(page,req.actor.id);
  }

  @Delete(':id') @UnscopedParams('id') @HttpCode(204)
  remove(@Req() req:ActorRequest,@ApiParam('id',idSchema) id:string) {
    return this.service.revoke(req.actor,parse(idSchema,id),false);
  }
}

@Controller('admin/oauth')
@Require('oauth.manage')
@SessionOnly()
class OAuthAdministration {
  constructor(@Inject(OAuthManagement) private readonly service:OAuthManagement) {}

  @Get('policy') @ApiResponse(policy)
  current() {return this.service.currentPolicy();}

  @Put('policy') @ApiResponse(policy)
  policy(@Req() req:ActorRequest,@ApiBody(policy) body:unknown) {
    return this.service.setPolicy(req.actor,body);
  }

  @Get('clients') @ApiResponse(pageResultSchema(appOutput))
  list(@ApiQuery(searchPageSchema) page:unknown) {
    return this.service.clients(page);
  }

  @Patch('clients/:id') @UnscopedParams('id') @ApiResponse(appOutput)
  review(@Req() req:ActorRequest,@ApiParam('id',idSchema) id:string,@ApiBody(adminPatch) body:unknown) {
    return this.service.review(req.actor,parse(idSchema,id),body);
  }

  @Post('clients/:id/revoke-access') @UnscopedParams('id') @HttpCode(200) @ApiResponse(appOutput) @ApiAdditionalResponse(409)
  revokeAccess(@Req() req:ActorRequest,@ApiParam('id',idSchema) id:string,@ApiBody(revokeClientAccess) body:unknown) {
    return this.service.revokeAccess(req.actor,parse(idSchema,id),parse(revokeClientAccess,body).expectedEnabled);
  }

  @Get('grants') @ApiResponse(pageResultSchema(grantOutput))
  grants(@ApiQuery(searchPageSchema) page:unknown) {
    return this.service.grants(page);
  }

  @Delete('grants/:id') @UnscopedParams('id') @HttpCode(204)
  revoke(@Req() req:ActorRequest,@ApiParam('id',idSchema) id:string) {
    return this.service.revoke(req.actor,parse(idSchema,id),true);
  }
}

@ApiSecurity({},{bearerAuth:[]}) @Controller('oauth/register')
@Require('oauth.register')
class DynamicRegistration {
  constructor(@Inject(OAuthManagement) private readonly service:OAuthManagement) {}

  @Header('Cache-Control','no-store') @Header('Pragma','no-cache')
  @AllowAnonymousRegistration() @Post() @ApiResponse(registeredOutput) @ApiAdditionalResponse({status:400,schema:registrationError},{status:429,schema:errorSchema})
  async register(@Req() req:Request & {actor?:ActorRequest['actor']},@ApiBody(registerInput) body:unknown,@Res({passthrough:true}) res:Response) {
    if (req.actor && (!req.actor.token || req.actor.token.pluginKey || req.actor.token.serviceAccount))
      throw new ApiError(403,'FORBIDDEN','A personal registration credential is required');
    const bad = (error:z.infer<typeof registrationError>['error']) => {
      res.status(400);
      return {error};
    };
    const source={ip:await clientAddress(req),userAgent:clientFamily(req.get('user-agent'))};
    if(!req.actor) await this.service.admitRegistration(source.ip,'dcr');
    if (!req.is('application/json')) return bad('invalid_client_metadata');
    const result = (req.actor?registerInput:anonymousRegisterInput).safeParse(body);
    if (!result.success) return bad(result.error.issues.some(e=>e.path[0]==='redirect_uris')?'invalid_redirect_uri':'invalid_client_metadata');
    const meta = result.data;
    if (!meta.redirect_uris.length) return bad('invalid_redirect_uri');
    if (meta.software_statement!==undefined) return bad('unapproved_software_statement');
    const refresh = meta.grant_types.includes('refresh_token');
    const named = meta.scope?.split(' ');
    // Clients of an MCP server copy identity scopes from server metadata. A client without an owner never holds them.
    const scopes = (req.actor?named:named?.filter(scope=>!identityScopes.includes(scope))) ?? [...(req.actor?['read']:defaultClientScopes),...(refresh?['offline_access']:[])];
    if (!meta.grant_types.includes('authorization_code') || scopes.includes('offline_access')!==refresh)
      return bad('invalid_client_metadata');
    const availableScopes=req.actor?scopes:unverifiedScopes(scopes);
    if (!availableScopes.length) return bad('invalid_client_metadata');
    const schema=req.actor?createClient:anonymousClient;
    const input = schema.safeParse({name:meta.client_name ?? new URL(meta.redirect_uris[0]!).hostname,
      redirectUris:meta.redirect_uris,clientUri:meta.client_uri,authMethod:meta.token_endpoint_auth_method,scopes});
    if (!input.success) return bad('invalid_client_metadata');
    try {
      const app = req.actor ? await this.service.create(req.actor,input.data,true) :
        await this.service.registerAnonymous(input.data,source);
      return {client_id:app.id,client_id_issued_at:Math.floor(new Date(app.createdAt).getTime()/1000),
        ...(app.secret && {client_secret:app.secret,client_secret_expires_at:0}),
        client_name:app.name,client_uri:app.clientUri ?? undefined,redirect_uris:app.redirectUris,scope:availableScopes.join(' '),
        grant_types:meta.grant_types,response_types:meta.response_types,token_endpoint_auth_method:app.authMethod};
    } catch (error) {
      if (error instanceof ApiError && error.getStatus()===400) {
        const body=error.getResponse() as {error:{code:string}};
        return bad(body.error.code==='DCR_REDIRECT_DENIED'?'invalid_redirect_uri':'invalid_client_metadata');
      }
      throw error;
    }
  }
}

@Module({providers:[OAuthManagement],exports:[OAuthManagement],controllers:[DeveloperClients,ConnectedApps,OAuthAdministration,DynamicRegistration]})
export class ManagementModule {}
