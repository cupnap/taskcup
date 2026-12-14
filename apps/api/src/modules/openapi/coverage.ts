import { RequestMethod } from '@nestjs/common';
import { HTTP_CODE_METADATA, METHOD_METADATA, ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import { DiscoveryService, MetadataScanner } from '@nestjs/core';
import type { INestApplicationContext } from '@nestjs/common';
import { apiMediaKey, apiResponseKey, apiSchemas, apiUploadKey } from '../../core/api-schema';

type Gap = 'response' | 'body' | 'query';

function inputs(controller: Function, method: string) {
  const args: Record<string, {index: number}> = Reflect.getMetadata(ROUTE_ARGS_METADATA, controller, method) ?? {};
  return new Set(Object.keys(args).map(key => Number(key.split(':')[0])));
}

function gaps(controller: Function, handler: Function, method: string, verb: RequestMethod): Gap[] {
  const status: number = Reflect.getMetadata(HTTP_CODE_METADATA, handler) ?? (verb === RequestMethod.POST ? 201 : 200);
  const media: string | undefined = Reflect.getMetadata(apiMediaKey, handler);
  const response = Reflect.getMetadata(apiResponseKey, handler);
  const {body, query} = apiSchemas(handler);
  const used = inputs(controller, method);
  const upload = Reflect.getMetadata(apiUploadKey, handler) as string | undefined;
  return [
    ...(status !== 204 && !response && !media ? ['response' as const] : []),
    ...(used.has(RouteParamtypes.BODY) && !body && !upload ? ['body' as const] : []),
    ...(used.has(RouteParamtypes.QUERY) && !query ? ['query' as const] : []),
  ];
}

export function undocumentedOperations(app: INestApplicationContext): string[] {
  const scanner = new MetadataScanner();
  const found: string[] = [];
  for (const {instance, metatype} of app.get(DiscoveryService).getControllers()) {
    if (!instance || !metatype) continue;
    for (const name of scanner.getAllMethodNames(Object.getPrototypeOf(instance))) {
      const handler = instance[name];
      const verb: RequestMethod | undefined = Reflect.getMetadata(METHOD_METADATA, handler);
      if (verb === undefined) continue;
      for (const gap of gaps(metatype, handler, name, verb)) found.push(metatype.name + '.' + name + ' ' + gap);
    }
  }
  return found.sort();
}
