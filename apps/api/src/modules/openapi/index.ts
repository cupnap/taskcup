import { Controller, Get, Header, Inject, Module, RequestMethod } from '@nestjs/common';
import { HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { DiscoveryModule, DiscoveryService, MetadataScanner } from '@nestjs/core';
import { actionRules, adfDocumentComponents, errorSchema, idSchema, richDocumentComponents, richDocumentSchema, oauthApiScopes, oauthScopeDescriptions, scopesForAction } from '@taskcup/shared';
import { z, type ZodType } from 'zod';
import { documentSchema, schemaAllowsUndefined } from '../../core/schema-document';
import { apiResponseMedia, apiRequestMedia, apiRequestHeaders, apiSecurityKey, apiRootServerKey, apiAdditionalResponses, apiBodyMediaKey, ApiResponse, apiExampleKey, apiMediaKey, apiSchemas, apiResponseKey, apiUploadKey, documentedWebhooks, pathSchemas } from '../../core/api-schema';
import { allowsVisitor, isReadOnlyRoute, isSessionOnly, projectParameterSchema, Public, routeAccess } from '../../core/routes';
import {isVersionedRestRoute, nativeRestOperation, nativeRestPrefix} from '../../core/rest-api';
import {loginIpMode} from '../../core/login-admission';

import {postmanCollection,postmanCollectionSchema} from './postman';

const limitHeaders = {
  'X-RateLimit-Limit':{description:'Maximum capacity of the reported request budget',schema:{type:'integer'}},
  'X-RateLimit-Remaining':{description:'Capacity remaining in that budget',schema:{type:'integer'}},
  'X-RateLimit-NearLimit':{description:'Whether less than one fifth of capacity remains',schema:{type:'boolean'}},
};
const limitRejectionHeaders = {
  ...limitHeaders,
  'X-RateLimit-Reset':{description:'UTC timestamp when capacity becomes available',schema:{type:'string',format:'date-time'}},
  'RateLimit-Reason':{description:'Limit that prevented admission',schema:{type:'string'}},
  'Retry-After':{description:'Seconds until the client can retry',schema:{type:'integer',minimum:1}},
};

function schemaFor(input: ZodType, documentName = 'RichDocument') {
  return documentSchema(input,{reference:schema => schema === richDocumentSchema
    ? '#/components/schemas/'+documentName : undefined});
}
function routePaths(target: Function): string[] {
  const paths: string | string[] = Reflect.getMetadata(PATH_METADATA,target);
  return Array.isArray(paths) ? paths : [paths ?? ''];
}
function operationFor(controller: Function, handler: Function, path: string, verb: string) {
  const compatibility = path.startsWith('/rest/api/2/') || isVersionedRestRoute(path.slice(1));
  const toSchema = (input: ZodType) => schemaFor(input, compatibility ? 'AdfDocument' : 'RichDocument');
  const policy = routeAccess(handler,controller);
  if (!policy) throw Error('Missing access declaration on '+controller.name+'.'+handler.name);
  const action = 'action' in policy ? policy.action : undefined;
  const rateLimited = (!('signed' in policy && policy.signed) || loginIpMode(handler)==='credential') && !path.startsWith('/health');
  const pluginCredential=action && actionRules[action].pluginCredential;
  const tokenOnly=action && actionRules[action].tokenOnly;
  const readOnly = ['get','head','options'].includes(verb) || isReadOnlyRoute(handler);
  const visitor = action && allowsVisitor(handler,controller,action,verb.toUpperCase());
  const scopes = action && !isSessionOnly(handler,controller) ? scopesForAction(action,!readOnly) : [];
  const parameters: {in:string; name:string; required:boolean; schema:unknown; example?:unknown}[] =
    [...path.matchAll(/{(\w+)}/g)].map(([,name]) => ({
      in:'path',name:name!,required:true,schema:toSchema(pathSchemas(handler)[name!] ?? projectParameterSchema(name!) ?? (/id$/i.test(name!) ? idSchema : z.string())),
    }));
  for(const [name,schema] of Object.entries(apiRequestHeaders(handler)))
    parameters.push({in:'header',name,required:!schemaAllowsUndefined(schema),schema:toSchema(schema)});
  const example = Reflect.getMetadata(apiExampleKey,handler) as {scope:string;query:Record<string,string>} | undefined;
  const {body,query} = apiSchemas(handler);
  if (query) {
    const schema = toSchema(query) as {properties?:Record<string,unknown>; required?:string[]};
    for (const [name,property] of Object.entries(schema.properties ?? {}))
      parameters.push({in:'query',name,required:schema.required?.includes(name) ?? false,schema:property,example:example?.query[name]});
  }
  const field = Reflect.getMetadata(apiUploadKey,handler) as string | undefined;
  const bodyMedia = Reflect.getMetadata(apiBodyMediaKey,handler) as string | undefined;
  const multipart = field && body ? toSchema(body) as {properties?:Record<string,unknown>;required?:string[]} : undefined;
  const requestBody = field
    ? {required:true,content:{'multipart/form-data':{schema:{type:'object',
      properties:{...multipart?.properties,[field]:{type:'string',format:'binary'}},required:[field,...multipart?.required ?? []]}}}}
    : body && {required:!schemaAllowsUndefined(body),content:{[bodyMedia ?? 'application/json']:{schema:toSchema(body)},
      ...Object.fromEntries(Object.entries(apiRequestMedia(handler)).map(([format,schema])=>[format,{schema:toSchema(schema)}]))}};
  const status: number = Reflect.getMetadata(HTTP_CODE_METADATA,handler) ?? (verb === 'post' ? 201 : 200);
  const media: string | undefined = Reflect.getMetadata(apiMediaKey,handler);
  const errorResponse = media==='application/scim+json'
    ? {description:'SCIM error',content:{[media]:{schema:toSchema(z.object({
      schemas:z.tuple([z.literal('urn:ietf:params:scim:api:messages:2.0:Error')]),
      status:z.string(),detail:z.string(),scimType:z.string().optional(),
    }))}}}
    : {description:'Taskcup API error',content:{'application/json':{schema:{$ref:'#/components/schemas/Error'}}}};
  const response: ZodType | undefined = Reflect.getMetadata(apiResponseKey,handler);
  const explicitSecurity:Record<string,string[]>[]|undefined =
    Reflect.getMetadata(apiSecurityKey,handler) ?? Reflect.getMetadata(apiSecurityKey,controller);
  const delegated = action && !action.startsWith('webhook.') && action!=='oauth.register'
    ? scopes.filter(scope=>Object.hasOwn(oauthScopeDescriptions,scope)).map(scope=>({oauth2:[scope]})) : [];
  const security:Record<string,string[]>[] = explicitSecurity ?? (pluginCredential || tokenOnly ? [{bearerAuth:[]}]
    : action ? [{cookieAuth:[]},...(scopes.length ? [{bearerAuth:[]}] : []),...delegated,...(visitor ? [{}] : [])] : []);
  const additionalResponses = Object.fromEntries(apiAdditionalResponses(handler).map(({status, schema, media: additionalMedia}) => [
    status, status >= 400 && !schema ? errorResponse : {
      description:status >= 400 ? 'Request rejected' : 'Successful response',
      ...(schema && {content:{[additionalMedia ?? media ?? 'application/json']:{schema:toSchema(schema)}}}),
    },
  ]));
  return {
    ...((Reflect.getMetadata(apiRootServerKey,controller) || isVersionedRestRoute(path.slice(1))) && {servers:[{url:'/'}]}),
    operationId:controller.name+'.'+handler.name, tags:[path.split('/')[1]],
    'x-permission':action ?? 'public','x-token-scopes':scopes,'x-example-request':example,
    ...(pluginCredential?{'x-plugin-credential':true}:{}),
    security:!explicitSecurity && path.startsWith('/rest/api/3/') && scopes.length
      ? [...security,{jiraTokenBasic:[]}] : security,
    parameters, requestBody,
    responses:{
      ...additionalResponses,
      ...(rateLimited && {429:{
        ...(additionalResponses[429] ?? errorResponse),
        description:'Request budget exhausted',
        headers:limitRejectionHeaders,
      }}),
      [status]:{description:'Successful response',...(rateLimited && {headers:limitHeaders}),content: status===204 ? undefined :
        {[media ?? 'application/json']:{schema:response ? toSchema(response) : media ? {type:'string'} : undefined},
          ...Object.fromEntries(Object.entries(apiResponseMedia(handler)).map(([format,schema])=>[format,{schema:toSchema(schema)}]))}},
      default:errorResponse,
    },
  };
}
export function openApiDocument(discovery: DiscoveryService) {
  const paths: Record<string, Record<string, ReturnType<typeof operationFor>>> = {};
  const scanner = new MetadataScanner();
  for (const {instance,metatype} of discovery.getControllers()) {
    if (!instance || !metatype) continue;
    for (const name of scanner.getAllMethodNames(Object.getPrototypeOf(instance))) {
      const handler = instance[name];
      const method: RequestMethod | undefined = Reflect.getMetadata(METHOD_METADATA,handler);
      if (method === undefined) continue;
      const verb = RequestMethod[method]!.toLowerCase();
      let primary = true;
      for (const prefix of routePaths(metatype)) for (const route of routePaths(handler)) {
        const path = '/' + [prefix,route].join('/').split('/').filter(Boolean).join('/').replace(/:(\w+)/g,'{$1}');
        const operation = operationFor(metatype,handler,path,verb);
        if (!primary) operation.operationId += ':'+path;
        primary = false;
        (paths[path] ??= {})[verb] = operation;
        if (!isVersionedRestRoute(path.slice(1)) && nativeRestOperation(handler,metatype)) (paths[nativeRestPrefix + path] ??= {})[verb] = {
          ...operation, operationId:operation.operationId+':v3', servers:[{url:'/'}],
        };
      }
    }
  }
  return {
    openapi:'3.1.0',info:{title:'Taskcup API',version:'1'},servers:[{url:'/api'}],
    jsonSchemaDialect:'http://json-schema.org/draft-07/schema#',
    paths,
    webhooks:Object.fromEntries([...documentedWebhooks].map(([name, definition]) => [name,{post:{
      description:definition.description,
      parameters:[{in:'header',name:definition.signatureHeader,required:true,schema:{type:'string'}}],
      requestBody:{required:true,content:{'application/json':{schema:schemaFor(definition.schema)}}},
      responses:{'2XX':{description:'Receiver accepted this event'}},
      'x-signature-examples':definition.examples,
    }}])),
    components:{schemas:{Error:schemaFor(errorSchema),...richDocumentComponents,...adfDocumentComponents},securitySchemes:{
      jiraTokenBasic:{type:'http',scheme:'basic',description:'Taskcup account email or UUID and API token for Jira-compatible routes'},
      oauthClientBasic:{type:'http',scheme:'basic',description:'Registered confidential OAuth client ID and secret'},
      oauth2:{type:'oauth2',flows:{
        authorizationCode:{authorizationUrl:'/api/oauth/authorize',tokenUrl:'/api/oauth/token',scopes:oauthScopeDescriptions},
        clientCredentials:{tokenUrl:'/api/oauth/token',scopes:Object.fromEntries(oauthApiScopes
          .filter(scope=>scope!=='system:admin').map(scope=>[scope,oauthScopeDescriptions[scope]]))},
      }},
      bearerAuth:{type:'http',scheme:'bearer',description:'Personal or service account API token'},
      cookieAuth:{type:'apiKey',in:'cookie',name:'taskcup_session',
        description:'Cookie mutations require the application Origin and X-Taskcup-Request: 1.'},
    }},
  };
}
@Controller()
class OpenApiController {
  private document?: ReturnType<typeof openApiDocument>;
  private collection?: ReturnType<typeof postmanCollection>;
  constructor(@Inject(DiscoveryService) private readonly discovery: DiscoveryService) {}
  @Get('openapi.json') @Public() @ApiResponse(z.object({openapi:z.literal('3.1.0')}).passthrough().describe('OpenAPI 3.1 document of this Taskcup API'))
  specification() {
    return this.document ??= openApiDocument(this.discovery);
  }
  @Get('postman.json') @Public() @ApiResponse(postmanCollectionSchema)
  @Header('Content-Disposition','attachment; filename="taskcup.postman_collection.json"')
  postman() {
    return this.collection ??= postmanCollection(this.specification());
  }
}
@Module({imports:[DiscoveryModule], controllers:[OpenApiController]})
export class featureModule {}
