import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { RequestMethod } from '@nestjs/common';
import { pathSchemas } from '../src/core/api-schema';
import { routeDefinitions } from '../src/core/route-patterns';
import { projectParameterSchema } from '../src/core/routes';
import { issueFixture, rejected, response } from './issues-fixture';

const identifier = /(?:id|key|token)$|^installation$/i;

test('malformed security-triage record IDs are rejected before PostgreSQL',async t=>{
  const f = await issueFixture(t);
  const path = '/projects/'+f.main.id+'/devops/vulnerabilities/';
  const post = (id:string) => f.request(f.admin,path+id+'/issues','POST',{title:'Проверить отчёт сканера'});
  await rejected(await post('xyz'),400,'INVALID_INPUT');
  await rejected(await post(randomUUID()),404,'NOT_FOUND');
});

test('the API route registry rejects malformed identifiers in each path position',async t=>{
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {key,id} = await response<{key:string;id:string}>(await f.request(f.admin,f.list,'POST',
    {title:'Проверить маршрут приёмки груза'}),201);
  const preferred:Record<string,string> = {projectId:f.main.id,issueId:id,issueKey:key,inactiveIssueKey:key,
    directoryKind:'users',kind:'issue-types',scimResourceType:'User',scimSchema:'urn:ietf:params:scim:schemas:core:2.0:User',
    action:'project.view',propertyKey:'warehouse.pickup',pluginKey:'warehouse-pickup',moduleKey:'stock',storageKey:'stock'};
  const errors:string[] = [];
  const visited = new Set<string>();
  for (const {method,handler,parts,root} of routeDefinitions(f.app)) {
    const verb = RequestMethod[method]!;
    const template = '/'+parts.join('/');
    const base = root ? new URL(f.base).origin : f.base;
    for (const match of template.matchAll(/:(\w+)/g)) {
      const parameter = match[1]!;
      if (!identifier.test(parameter)) continue;
      const scenario = verb+' '+template+' '+parameter;
      if (visited.has(scenario)) continue;
      visited.add(scenario);
      const schema = pathSchemas(handler)[parameter] ?? projectParameterSchema(parameter);
      const invalid = schema && !schema.safeParse('xyz').success ? 'xyz' : '%00';
      const path = template.replace(/:(\w+)/g,(_match:string,param:string)=>param===parameter ? invalid
        : encodeURIComponent(preferred[param] ?? randomUUID())).replace(/\*\w+/g,'asset.txt');
      const body = template.endsWith('/vulnerabilities/:recordId/issues') ? {title:'Разобрать находку'} : {};
      const result = await fetch(base+path,{method:verb,redirect:'manual',
        headers:{cookie:f.admin.cookie,origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json'},
        body:['GET','HEAD'].includes(verb) ? undefined : JSON.stringify(body),
      });
      if (result.status<400 || result.status>=500) errors.push(scenario+' → '+result.status);
      await result.arrayBuffer();
    }
  }
  assert.ok(visited.size>=200,'Expected the complete application route registry, got '+visited.size);
  t.diagnostic('Checked '+visited.size+' route and identifier positions');
  assert.deepEqual(errors,[]);
});
