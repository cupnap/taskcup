import {RequestMethod,type INestApplication} from '@nestjs/common';
import {METHOD_METADATA,PATH_METADATA} from '@nestjs/common/constants';
import {DiscoveryService,MetadataScanner} from '@nestjs/core';
import {apiRootServerKey} from './api-schema';

function paths(target:Function):string[] {
  const path:string|string[]=Reflect.getMetadata(PATH_METADATA,target)??'';
  return Array.isArray(path)?path:[path];
}

export function* routeDefinitions(app:INestApplication) {
  const scanner=new MetadataScanner();
  for (const {instance,metatype} of app.get(DiscoveryService).getControllers()) {
    if (!instance || !metatype) continue;
    for (const name of scanner.getAllMethodNames(Object.getPrototypeOf(instance))) {
      const handler=instance[name];
      const method:RequestMethod|undefined=Reflect.getMetadata(METHOD_METADATA,handler);
      if (method===undefined) continue;
      for (const prefix of paths(metatype)) for (const suffix of paths(handler)) {
        const parts=[prefix,suffix].join('/').split('/').filter(Boolean);
        yield {method,handler,controller:metatype,parts,root:!!Reflect.getMetadata(apiRootServerKey,metatype)};
      }
    }
  }
}

export function rootRouteExclusions(app:INestApplication) {
  return [...new Set([...routeDefinitions(app)].filter(route=>route.root).map(route=>route.parts.join('/')))];
}

export function apiRoutePatterns(app: INestApplication, include: (
  handler: Function, controller: Function, parts: string[],
) => boolean, flags = '') {
  const patterns=new Map<string,string[]>();
  for (const {method,handler,controller,parts,root} of routeDefinitions(app)) {
    if (!include(handler,controller,parts)) continue;
    // Only the standard literal and named-parameter syntax is opt-in.
    if (parts.some(part=>!/^:?[\w.-]+$/.test(part))) continue;
    const verb = RequestMethod[method]!;
    const group = patterns.get(verb) ?? [];
    patterns.set(verb,group);
    group.push((root ? '/' : '/api/')+parts.map(part=>part.startsWith(':')?'[^/]+':part.replaceAll('.','\\.')).join('/'));
  }
  // Nest decorators supply these escaped route fragments at startup.
  // eslint-disable-next-line regex-safety/dynamic-regex
  return new Map([...patterns].map(([method,group])=>[method,new RegExp('^(?:'+group.join('|')+')/?$',flags)]));
}
