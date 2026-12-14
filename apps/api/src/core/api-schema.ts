import { Body, Param, Query, SetMetadata } from '@nestjs/common';
import { requestLimits } from '@taskcup/shared';
import type { ZodTypeAny } from 'zod';

export const apiSecurityKey = Symbol('OpenAPI security');
export const ApiSecurity = (...requirements:Record<string,string[]>[]) => SetMetadata(apiSecurityKey,requirements);
export const apiRootServerKey = Symbol('Root server');
export const ApiRootServer = () => SetMetadata(apiRootServerKey,true);

export const documentBodyKey = Symbol('Rich document request body');
export const authenticatedDocumentBodyKey = Symbol('Authenticated document request body');
export const jsonValueBodyKey = Symbol('JSON value request body');
const inputs = Symbol('API request schemas');
type Schema = ZodTypeAny | (() => ZodTypeAny);
type InputSchemas = {body?: Schema; query?: ZodTypeAny};
function inputSchemas(handler: Function): InputSchemas {
  return Reflect.getOwnMetadata(inputs,handler) ?? {};
}
export function apiSchemas(handler: Function) {
  const {body, query} = inputSchemas(handler);
  return {body: typeof body === 'function' ? body() : body, query};
}
function parameter(kind: keyof InputSchemas, schema: Schema, bodyParser?: symbol, parserValue: boolean | number = true): ParameterDecorator {
  return (target,method,position) => {
    if (method === undefined) throw Error('API input requires a route');
    const handler = Object.getOwnPropertyDescriptor(target,method)!.value;
    if (bodyParser) Reflect.defineMetadata(bodyParser, parserValue, handler);
    Reflect.defineMetadata(inputs,{...inputSchemas(handler),[kind]:schema},handler);
    (kind === 'body' ? Body() : Query())(target,method,position);
  };
}
export const ApiBody = (schema: Schema) => parameter('body',schema);
export const ApiDocumentBody = (schema: Schema) => parameter('body',schema,documentBodyKey);
export const ApiAuthenticatedDocumentBody = (schema: Schema, limit = requestLimits.jsonBytes) => {
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new RangeError('Invalid authenticated document body limit');
  return parameter('body',schema,authenticatedDocumentBodyKey,limit);
};
export const ApiJsonValueBody = (schema: Schema) => parameter('body',schema,jsonValueBodyKey);
export const ApiQuery = (schema: ZodTypeAny) => parameter('query',schema);
export const apiExampleKey = Symbol('API example');
export const ApiExample = (example: {scope:string; query:Record<string,string>}) => SetMetadata(apiExampleKey, example);
export const apiUploadKey = Symbol('API multipart field');
export const ApiUpload = (field: string) => SetMetadata(apiUploadKey,field);
export const apiBodyMediaKey = Symbol('API request media type');
export const ApiBodyMediaType = (type:string) => SetMetadata(apiBodyMediaKey,type);
const additionalRequestMedia=Symbol('OpenAPI request representations');
export const ApiRequestMedia=(media:Record<string,ZodTypeAny>)=>SetMetadata(additionalRequestMedia,media);
export function apiRequestMedia(handler:Function):Record<string,ZodTypeAny>{return Reflect.getMetadata(additionalRequestMedia,handler)??{};}
export const apiMediaKey = Symbol('API response media type');
export const ApiMediaType = (type: string) => SetMetadata(apiMediaKey,type);
const headerSchemas=Symbol('OpenAPI request headers');
export const ApiRequestHeaders=(headers:Record<string,ZodTypeAny>)=>SetMetadata(headerSchemas,headers);
export function apiRequestHeaders(handler:Function):Record<string,ZodTypeAny>{return Reflect.getMetadata(headerSchemas,handler)??{};}
const extraMedia=Symbol('OpenAPI response representations');
export const ApiResponseMedia=(media:Record<string,ZodTypeAny>)=>SetMetadata(extraMedia,media);
export function apiResponseMedia(handler:Function):Record<string,ZodTypeAny>{return Reflect.getMetadata(extraMedia,handler)??{};}
export const apiResponseKey = Symbol('API response schema');
export const ApiResponse = (schema: ZodTypeAny) => SetMetadata(apiResponseKey,schema);

export const apiAdditionalResponseKey = Symbol('API additional response');
type AdditionalResponse = {status: number; schema?: ZodTypeAny; media?:string};
export const ApiAdditionalResponse = (...responses: (number | AdditionalResponse)[]) =>
  SetMetadata(apiAdditionalResponseKey, responses.map(response =>
    typeof response === 'number' ? {status: response} : response));
export const apiAdditionalResponses = (handler: Function): AdditionalResponse[] =>
  Reflect.getMetadata(apiAdditionalResponseKey, handler) ?? [];

const paramSchemas = Symbol('API path parameter schemas');
export function pathSchemas(handler: Function): Record<string,ZodTypeAny> {
  return Reflect.getOwnMetadata(paramSchemas,handler) ?? {};
}
export function ApiParam(name: string, schema: ZodTypeAny): ParameterDecorator {
  return (target,method,position) => {
    if (method === undefined) throw Error('API parameter requires a route');
    const handler = Object.getOwnPropertyDescriptor(target,method)!.value;
    Reflect.defineMetadata(paramSchemas,{...pathSchemas(handler),[name]:schema},handler);
    Param(name)(target,method,position);
  };
}

type WebhookDefinition = {
  schema: ZodTypeAny; signatureHeader: string; description: string; examples: Record<string, string>;
};
export const documentedWebhooks = new Map<string, WebhookDefinition>();
export function describeWebhook(name: string, definition: WebhookDefinition) {
  if (documentedWebhooks.has(name)) throw Error('Duplicate webhook definition ' + name);
  documentedWebhooks.set(name, definition);
}
